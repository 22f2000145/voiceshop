// Starts a local PostgreSQL (embedded binaries), creates roles, runs migrations, writes .env for development.
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { bootstrap } from '../src/db/bootstrap';
import { migrate } from '../src/db/migrate';

const root = join(import.meta.dirname, '..');
const dataDir = join(root, '.pgdata');
const envFile = join(root, '.env');
const port = 54329;

let env: Record<string, string> = {};
if (existsSync(envFile)) {
  for (const l of readFileSync(envFile, 'utf8').split('\n')) {
    const i = l.indexOf('=');
    if (i > 0) env[l.slice(0, i)] = l.slice(i + 1);
  }
} else {
  const rnd = () => randomBytes(32).toString('base64');
  const { privateKey } = generateKeyPairSync('ed25519');
  env = {
    NODE_ENV: 'development',
    PG_SUPER_PW: randomBytes(18).toString('base64url'),
    PG_OWNER_PW: randomBytes(18).toString('base64url'),
    PG_APP_PW: randomBytes(18).toString('base64url'),
    PG_JOBS_PW: randomBytes(18).toString('base64url'),
    FIELD_KEY: rnd(),
    PHONE_PEPPER: rnd(),
    OTP_PEPPER: rnd(),
    JWT_PRIVATE_KEY: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64'),
    SMS_PROVIDER: 'console',
    PUBLIC_ORIGIN: 'http://localhost:5173',
    NEW_DEVICE_COOLOFF_HOURS: '24',
  };
  env.DATABASE_URL = `postgres://vs_app:${env.PG_APP_PW}@127.0.0.1:${port}/voiceshop`;
  env.DATABASE_JOBS_URL = `postgres://vs_jobs:${env.PG_JOBS_PW}@127.0.0.1:${port}/voiceshop`;
  env.DATABASE_OWNER_URL = `postgres://vs_owner:${env.PG_OWNER_PW}@127.0.0.1:${port}/voiceshop`;
  writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
  console.log('wrote apps/server/.env (keep it secret; it is git-ignored)');
}

const pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: env.PG_SUPER_PW!, port, persistent: true, onLog: () => {} });
if (!existsSync(join(dataDir, 'PG_VERSION'))) await pg.initialise();
await pg.start();
await bootstrap(`postgres://postgres:${env.PG_SUPER_PW}@127.0.0.1:${port}/postgres`, { db: 'voiceshop', ownerPw: env.PG_OWNER_PW!, appPw: env.PG_APP_PW!, jobsPw: env.PG_JOBS_PW! });
await migrate(env.DATABASE_OWNER_URL!);
console.log(`PostgreSQL running on 127.0.0.1:${port}. Press Ctrl+C to stop.`);
const stop = async () => { await pg.stop(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
