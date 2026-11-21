import EmbeddedPostgres from 'embedded-postgres';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import type { TestProject } from 'vitest/node';
import { bootstrap } from '../src/db/bootstrap';
import { migrate } from '../src/db/migrate';

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });
}

export default async function setup(project: TestProject) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'vs-pg-'));
  const port = await freePort();
  const pw = () => randomBytes(12).toString('hex');
  const su = pw(), owner = pw(), appPw = pw(), jobs = pw();
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: su, port, persistent: false, onLog: () => {} });
  await pg.initialise();
  await pg.start();
  await bootstrap(`postgres://postgres:${su}@127.0.0.1:${port}/postgres`, { db: 'voiceshop_test', ownerPw: owner, appPw, jobsPw: jobs });
  const base = `@127.0.0.1:${port}/voiceshop_test`;
  await migrate(`postgres://vs_owner:${owner}${base}`, () => {});
  project.provide('DB', {
    app: `postgres://vs_app:${appPw}${base}`,
    owner: `postgres://vs_owner:${owner}${base}`,
    jobs: `postgres://vs_jobs:${jobs}${base}`,
    superuser: `postgres://postgres:${su}${base}`,
  });
  return async () => {
    await pg.stop();
    rmSync(dir, { recursive: true, force: true });
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    DB: { app: string; owner: string; jobs: string; superuser: string };
  }
}
