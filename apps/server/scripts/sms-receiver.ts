// Local test receiver for SMS_PROVIDER=webhook: checks the signature and prints the OTP. Development only.
//   npm run sms:test      (uses SMS_WEBHOOK_SECRET from apps/server/.env)
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { signWebhook } from '../src/lib/sms';

import { existsSync } from 'node:fs';
import { join } from 'node:path';

const envFile = join(import.meta.dirname, '..', '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);
const secret = process.env.SMS_WEBHOOK_SECRET;
if (!secret) throw new Error('Set SMS_WEBHOOK_SECRET');

createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const got = String(req.headers['x-voiceshop-signature'] ?? '');
  const t = Number(/^t=(\d+),/.exec(got)?.[1]);
  const want = signWebhook(secret, body, t);
  const ok = got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want)) && Math.abs(Date.now() / 1000 - t) < 300;
  console.log(ok ? `signature ok: ${body}` : 'rejected: bad or old signature');
  res.writeHead(ok ? 200 : 401).end();
}).listen(9099, '127.0.0.1', () => console.log('listening on http://127.0.0.1:9099'));
