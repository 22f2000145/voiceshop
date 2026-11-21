import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import pg from 'pg';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '../../migrations');

/** Apply pending migrations as the schema owner. Refuses if an applied file has changed. */
export async function migrate(ownerUrl: string, log = (s: string) => console.log(s)): Promise<void> {
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    await c.query('create table if not exists schema_migrations (name text primary key, sha256 text not null, applied_at timestamptz not null default now())');
    await c.query('revoke all on schema_migrations from public');
    const done = new Map((await c.query('select name, sha256 from schema_migrations')).rows.map((r) => [r.name, r.sha256]));
    for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) {
      const sql = readFileSync(join(MIGRATIONS, f), 'utf8');
      const sum = createHash('sha256').update(sql).digest('hex');
      if (done.has(f)) {
        if (done.get(f) !== sum) throw new Error(`migration ${f} was changed after it was applied`);
        continue;
      }
      await c.query('begin');
      try {
        await c.query(sql);
        await c.query('insert into schema_migrations (name, sha256) values ($1, $2)', [f, sum]);
        await c.query('commit');
        log(`applied ${f}`);
      } catch (e) {
        await c.query('rollback');
        throw e;
      }
    }
  } finally {
    await c.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const url = process.env.DATABASE_OWNER_URL;
  if (!url) throw new Error('DATABASE_OWNER_URL is required');
  await migrate(url);
}
