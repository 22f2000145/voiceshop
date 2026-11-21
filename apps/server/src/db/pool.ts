import pg from 'pg';

// int8 → number, refusing values that are not safe integers (money and quantities are bounded far below 2^53).
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error('int8 out of safe range');
  return n;
});
// numeric (sum() of bigint) → number with the same guard
pg.types.setTypeParser(1700, (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) throw new Error('numeric out of range');
  return n;
});

export type Db = pg.PoolClient;

export function createPool(url: string, max = 10): pg.Pool {
  return new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 });
}

export interface TxContext {
  shopId?: string | null;
  userId?: string | null;
}

/** Run fn in a transaction with RLS context set transaction-locally. */
export async function withTx<T>(pool: pg.Pool, ctx: TxContext, fn: (db: Db) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('begin');
    await db.query(
      "select set_config('app.shop_id', $1, true), set_config('app.user_id', $2, true), set_config('statement_timeout', '8000', true)",
      [ctx.shopId ?? '', ctx.userId ?? ''],
    );
    const out = await fn(db);
    await db.query('commit');
    return out;
  } catch (e) {
    try {
      await db.query('rollback');
    } catch {
      /* connection may be broken */
    }
    throw e;
  } finally {
    db.release();
  }
}
