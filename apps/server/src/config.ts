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
  SMS_PROVIDER: z.enum(['console', 'capture', 'webhook', 'gchat', 'none']).default('console'),
  /** SMS_PROVIDER=webhook: where OTPs are POSTed, and the shared secret that signs each request. See docs/sms.md */
  SMS_WEBHOOK_URL: z.url({ protocol: /^https?$/ }).optional(),
  SMS_WEBHOOK_SECRET: z.string().min(32).optional(),
  /** SMS_PROVIDER=gchat (testing only): a Google Chat space's incoming webhook. The URL itself is a secret. */
  GCHAT_WEBHOOK_URL: z.string().startsWith('https://chat.googleapis.com/v1/spaces/').optional(),
  /** Optional AI help (docs/ai.md). Keys stay on the server. */
  AI_PROVIDER: z.enum(['none', 'groq', 'gemini']).default('none'),
  AI_API_KEY: z.string().optional(),
  AI_MODEL: z.string().optional(),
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
  if (c.SMS_PROVIDER === 'webhook' && (!c.SMS_WEBHOOK_URL || !c.SMS_WEBHOOK_SECRET))
    throw new Error('SMS_PROVIDER=webhook needs SMS_WEBHOOK_URL and SMS_WEBHOOK_SECRET');
  if (c.SMS_PROVIDER === 'gchat' && !c.GCHAT_WEBHOOK_URL) throw new Error('SMS_PROVIDER=gchat needs GCHAT_WEBHOOK_URL');
  if (c.AI_PROVIDER !== 'none' && !c.AI_API_KEY) throw new Error('AI_PROVIDER needs AI_API_KEY');
  if (c.NODE_ENV === 'production') {
    if (c.SMS_PROVIDER === 'webhook' && !c.SMS_WEBHOOK_URL!.startsWith('https://')) throw new Error('SMS_WEBHOOK_URL must be https in production');
    if (c.SMS_PROVIDER === 'console' || c.SMS_PROVIDER === 'capture' || c.SMS_PROVIDER === 'gchat') throw new Error('SMS_PROVIDER must be a real provider in production');
    if (!c.PUBLIC_ORIGIN.startsWith('https://')) throw new Error('PUBLIC_ORIGIN must be https in production');
  }
  return c;
}
