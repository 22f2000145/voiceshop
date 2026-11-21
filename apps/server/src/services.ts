import type { Config } from './config';
import type { Services } from './context';
import { createPool } from './db/pool';
import { b64key, FieldCipher } from './lib/crypto';
import { MemoryRateLimiter } from './lib/ratelimit';
import { CaptureSms, ConsoleSms, NoSms, type SmsProvider } from './lib/sms';
import { TokenService } from './lib/tokens';

export function createServices(cfg: Config, overrides: Partial<Services> = {}): Services {
  const sms: SmsProvider = cfg.SMS_PROVIDER === 'console' ? new ConsoleSms() : cfg.SMS_PROVIDER === 'capture' ? new CaptureSms() : new NoSms();
  return {
    cfg,
    pool: createPool(cfg.DATABASE_URL),
    tokens: new TokenService(cfg.JWT_PRIVATE_KEY),
    cipher: new FieldCipher(b64key(cfg.FIELD_KEY, 'FIELD_KEY')),
    phonePepper: b64key(cfg.PHONE_PEPPER, 'PHONE_PEPPER'),
    otpPepper: b64key(cfg.OTP_PEPPER, 'OTP_PEPPER'),
    sms,
    limiter: new MemoryRateLimiter(),
    now: () => new Date(),
    ...overrides,
  };
}
