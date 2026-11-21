import pg from 'pg';

/** Create roles and database on a fresh cluster (dev/test only; production uses IaC). */
export async function bootstrap(superUrl: string, opts: { db: string; ownerPw: string; appPw: string; jobsPw: string }): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,40}$/.test(opts.db)) throw new Error('bad db name');
  const c = new pg.Client({ connectionString: superUrl });
  await c.connect();
  try {
    const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const roles = (await c.query("select rolname from pg_roles where rolname in ('vs_owner','vs_app','vs_jobs')")).rows.map((r) => r.rolname);
    if (!roles.includes('vs_owner')) await c.query(`create role vs_owner login password ${lit(opts.ownerPw)}`);
    if (!roles.includes('vs_app'))
      await c.query(`create role vs_app login password ${lit(opts.appPw)} nosuperuser nocreatedb nocreaterole nobypassrls noinherit`);
    if (!roles.includes('vs_jobs'))
      await c.query(`create role vs_jobs login password ${lit(opts.jobsPw)} nosuperuser nocreatedb nocreaterole bypassrls noinherit`);
    const exists = (await c.query('select 1 from pg_database where datname = $1', [opts.db])).rowCount;
    if (!exists) await c.query(`create database ${opts.db} owner vs_owner`);
    await c.query(`revoke all on database ${opts.db} from public`);
    await c.query(`grant connect on database ${opts.db} to vs_app, vs_jobs`);
  } finally {
    await c.end();
  }
}
