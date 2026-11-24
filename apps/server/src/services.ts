import type { Config } from './config';
import type { Services } from './context';
import { createPool } from './db/pool';
import { AI_PROVIDERS, HttpAi } from './lib/ai';
import { b64key, FieldCipher } from './lib/crypto';
import { MemoryRateLimiter } from './lib/ratelimit';
import { CaptureSms, ConsoleSms, GchatSms, NoSms, WebhookSms, type SmsProvider } from './lib/sms';
import { TokenService } from './lib/tokens';

function createSms(cfg: Config): SmsProvider {
  switch (cfg.SMS_PROVIDER) {
    case 'console': return new ConsoleSms();
    case 'capture': return new CaptureSms();
    case 'webhook': return new WebhookSms(cfg.SMS_WEBHOOK_URL!, cfg.SMS_WEBHOOK_SECRET!);
    case 'gchat': return new GchatSms(cfg.GCHAT_WEBHOOK_URL!);
    case 'none': return new NoSms();
  }
}

function createAi(cfg: Config): Services['ai'] {
  if (cfg.AI_PROVIDER === 'none') return null;
  const p = AI_PROVIDERS[cfg.AI_PROVIDER];
  return new HttpAi({ base: p.base, model: cfg.AI_MODEL || p.model, key: cfg.AI_API_KEY!, extra: cfg.AI_MODEL ? {} : p.extra });
}

export function createServices(cfg: Config, overrides: Partial<Services> = {}): Services {
  return {
    cfg,
    pool: createPool(cfg.DATABASE_URL),
    tokens: new TokenService(cfg.JWT_PRIVATE_KEY),
    cipher: new FieldCipher(b64key(cfg.FIELD_KEY, 'FIELD_KEY')),
    phonePepper: b64key(cfg.PHONE_PEPPER, 'PHONE_PEPPER'),
    otpPepper: b64key(cfg.OTP_PEPPER, 'OTP_PEPPER'),
    sms: createSms(cfg),
    ai: createAi(cfg),
    limiter: new MemoryRateLimiter(),
    now: () => new Date(),
    ...overrides,
  };
}
