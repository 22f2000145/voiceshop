import { z } from 'zod';

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(8080),
  HOST: z.string().default('127.0.0.1'),
  DATABASE_URL: z.string().min(1),
  /** 32-byte keys, base64. In production these come from a secrets manager / KMS. */
  FIELD_KEY: z.string().min(40),
  PHONE_PEPPER: z.string().min(40),
  OTP_PEPPER: z.string().min(40),
  /** Ed25519 private key, PKCS8 PEM base64 */
  JWT_PRIVATE_KEY: z.string().min(40),
  PUBLIC_ORIGIN: z.string().url().default('http://localhost:5173'),
  TRUST_PROXY: z.enum(['true', 'false']).default('false'),
  SMS_PROVIDER: z.enum(['console', 'capture', 'none']).default('console'),
  NEW_DEVICE_COOLOFF_HOURS: z.coerce.number().min(0).max(168).default(24),
  ACCOUNT_DELETE_WAIT_DAYS: z.coerce.number().int().min(0).max(60).default(7),
  STATIC_DIR: z.string().optional(),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const keys = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Invalid configuration: ${keys}`);
  }
  const c = parsed.data;
  if (c.NODE_ENV === 'production') {
    if (c.SMS_PROVIDER === 'console' || c.SMS_PROVIDER === 'capture') throw new Error('SMS_PROVIDER must be a real provider in production');
    if (!c.PUBLIC_ORIGIN.startsWith('https://')) throw new Error('PUBLIC_ORIGIN must be https in production');
  }
  return c;
}
