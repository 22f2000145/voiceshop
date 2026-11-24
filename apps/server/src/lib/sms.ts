import { createHmac, randomUUID } from 'node:crypto';

export interface SmsProvider {
  sendOtp(phoneE164: string, code: string): Promise<void>;
}

/** Development only: prints the OTP to the server console. Refused in production by config. */
export class ConsoleSms implements SmsProvider {
  async sendOtp(phone: string, code: string) {
    // eslint-disable-next-line no-console
    console.log(`[dev-sms] OTP for ${phone.slice(0, 3)}******${phone.slice(-4)}: ${code}`);
  }
}

/** Tests: keeps the last code per phone in memory. */
export class CaptureSms implements SmsProvider {
  last = new Map<string, string>();
  async sendOtp(phone: string, code: string) {
    this.last.set(phone, code);
  }
}

export class NoSms implements SmsProvider {
  async sendOtp(): Promise<void> {
    throw new Error('SMS provider not configured');
  }
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">`: proves the request is ours and is recent. */
export function signWebhook(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

/**
 * POSTs each OTP to a webhook (n8n, a cloud function...) that forwards it to the DLT SMS gateway.
 * No automatic retry: a retry after a timeout could send two SMS, and the user can tap "resend".
 * Errors never include the URL, phone or code, so nothing sensitive reaches the logs.
 */
export class WebhookSms implements SmsProvider {
  constructor(
    private url: string,
    private secret: string,
    private timeoutMs = 8000,
  ) {}

  async sendOtp(phone: string, code: string) {
    const body = JSON.stringify({ event: 'otp', id: randomUUID(), to: phone, code });
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-voiceshop-signature': signWebhook(this.secret, body) },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new Error('SMS webhook unreachable');
    }
    await res.body?.cancel();
    if (!res.ok) throw new Error(`SMS webhook returned ${res.status}`);
  }
}

/**
 * Testing only (refused in production): posts the OTP to a Google Chat space. Everyone in the space can read it,
 * so anyone there could log in as that number. Same error rules as WebhookSms.
 */
export class GchatSms implements SmsProvider {
  constructor(private url: string) {}

  async sendOtp(phone: string, code: string) {
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ text: `VoiceShop test login code for ${phone}: *${code}*` }),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new Error('Google Chat unreachable');
    }
    await res.body?.cancel();
    if (!res.ok) throw new Error(`Google Chat returned ${res.status}`);
  }
}
