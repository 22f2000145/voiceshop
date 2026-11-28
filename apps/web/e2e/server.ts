// End-to-end test server: a throwaway PostgreSQL, the real API, and the production web build, all on one origin.
// Started by Playwright (playwright.config.ts → webServer). Never used outside tests.
//
// A second, test-only port (E2E_CONTROL_PORT) lets tests read the OTP that was "sent", reset rate limits and
// script the AI's next answer. It is a separate listener in this process; the real app has no such routes.
import EmbeddedPostgres from 'embedded-postgres';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import pg from 'pg';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../../server/src/app';
import { loadConfig } from '../../server/src/config';
import { bootstrap } from '../../server/src/db/bootstrap';
import { migrate } from '../../server/src/db/migrate';
import { AiError, type AiClient } from '../../server/src/lib/ai';
import type { CaptureSms } from '../../server/src/lib/sms';
import { createServices } from '../../server/src/services';

const PORT = Number(process.env.E2E_PORT ?? 4173);
const CONTROL = Number(process.env.E2E_CONTROL_PORT ?? 4174);
const PG_PORT = Number(process.env.E2E_PG_PORT ?? 54391);
const dist = join(import.meta.dirname, '../dist');
if (!existsSync(join(dist, 'index.html'))) throw new Error('Build the web app first: npm run build -w @voiceshop/web');

const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'vs-e2e-pg-'));
const pw = () => randomBytes(12).toString('hex');
const su = pw(), owner = pw(), appPw = pw(), jobs = pw();
const db = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: su, port: PG_PORT, persistent: false, onLog: () => {} });
await db.initialise();
await db.start();
await bootstrap(`postgres://postgres:${su}@127.0.0.1:${PG_PORT}/postgres`, { db: 'voiceshop_e2e', ownerPw: owner, appPw, jobsPw: jobs });
await migrate(`postgres://vs_owner:${owner}@127.0.0.1:${PG_PORT}/voiceshop_e2e`, () => {});

const ownerPool = new pg.Pool({ connectionString: `postgres://vs_owner:${owner}@127.0.0.1:${PG_PORT}/voiceshop_e2e`, max: 2 });

// Scripted AI: tests register { when, answer }; a call whose input contains `when` gets `answer` (once).
// Keyed by text so tests running in parallel never take each other's answers. No match = the AI errors.
const aiQueue: Array<{ when: string; answer: unknown }> = [];
const fakeAi: AiClient = {
  async json(o) {
    const i = aiQueue.findIndex((a) => o.text.includes(a.when));
    if (i < 0) throw new AiError('no scripted answer'); // what a provider outage looks like
    return o.schema.parse(aiQueue.splice(i, 1)[0]!.answer);
  },
};

const cfg = loadConfig({
  NODE_ENV: 'test',
  PORT: String(PORT),
  HOST: '127.0.0.1',
  DATABASE_URL: `postgres://vs_app:${appPw}@127.0.0.1:${PG_PORT}/voiceshop_e2e`,
  FIELD_KEY: randomBytes(32).toString('base64'),
  PHONE_PEPPER: randomBytes(32).toString('base64'),
  OTP_PEPPER: randomBytes(32).toString('base64'),
  JWT_PRIVATE_KEY: Buffer.from(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64'),
  SMS_PROVIDER: 'capture',
  PUBLIC_ORIGIN: `http://localhost:${PORT}`,
  STATIC_DIR: dist,
  NEW_DEVICE_COOLOFF_HOURS: '24',
});
const svc = createServices(cfg, { ai: fakeAi });
const sms = svc.sms as CaptureSms;
const app = await buildApp(svc);
await app.listen({ port: PORT, host: '127.0.0.1' });

const control = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  let body = '';
  for await (const c of req) body += c;
  if (url.pathname === '/otp') {
    const phone = url.searchParams.get('phone') ?? '';
    return send(200, { code: sms.last.get(`+91${phone}`) ?? null });
  }
  if (url.pathname === '/skip-resend-wait') {
    // the same step the server tests take: move recent OTPs past the 30 s resend wait
    await ownerPool.query(`update otp_codes set created_at = created_at - interval '31 seconds' where created_at > now() - interval '31 seconds'`);
    svc.limiter.reset();
    return send(200, { ok: true });
  }
  if (url.pathname === '/reset-limits') {
    svc.limiter.reset();
    return send(200, { ok: true });
  }
  if (url.pathname === '/ai' && req.method === 'POST') {
    aiQueue.push(JSON.parse(body));
    return send(200, { queued: aiQueue.length });
  }
  if (url.pathname === '/health') return send(200, { ok: true });
  send(404, {});
});
control.listen(CONTROL, '127.0.0.1');
console.log(`e2e server on http://localhost:${PORT} (control ${CONTROL})`);

const stop = async () => {
  control.close();
  await app.close();
  await svc.pool.end();
  await ownerPool.end();
  await db.stop();
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
