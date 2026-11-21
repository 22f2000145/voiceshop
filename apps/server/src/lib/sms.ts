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
