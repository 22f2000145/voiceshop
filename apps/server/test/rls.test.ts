import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, cashBill, makeCustomer, makeItem, ownerWithShop, setupApp, uuid, type Ctx } from './helpers';

let c: Ctx;
let app: pg.Pool;
let A: Awaited<ReturnType<typeof ownerWithShop>>;
let B: Awaited<ReturnType<typeof ownerWithShop>>;

beforeAll(async () => {
  c = await setupApp();
  app = new pg.Pool({ connectionString: c.db.app, max: 3 });
  A = await ownerWithShop(c, { start: 'example' });
  B = await ownerWithShop(c, { start: 'example' });
  // give both shops data in every table
  for (const s of [A, B]) {
    const call = caller(c, s);
    const it = await makeItem(call, { price_paise: 1000 });
    const cu = await makeCustomer(call);
    const b = await call('POST', '/v1/bills', cashBill([{ id: it.id }], 1000, { customer_id: cu.id, payments: [{ mode: 'credit', amount_paise: 1000 }] }));
    expect(b.statusCode).toBe(201);
    const up = await call('POST', '/v1/supplier-bills', { image: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200)]).toString('base64') });
    expect(up.statusCode).toBe(201);
    await call('POST', '/v1/expenses', { client_id: uuid(), category: 'rent', amount_paise: 500 });
    await call('POST', `/v1/customers/${cu.id}/payments`, { client_id: uuid(), amount_paise: 200, mode: 'cash' });
  }
});
afterAll(async () => {
  await app.end();
  await c.close();
});

async function asApp<T>(shopId: string | null, userId: string | null, fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await app.connect();
  try {
    await db.query('begin');
    await db.query("select set_config('app.shop_id', $1, true), set_config('app.user_id', $2, true)", [shopId ?? '', userId ?? '']);
    return await fn(db);
  } finally {
    await db.query('rollback').catch(() => {});
    db.release();
  }
}

describe('row-level security', () => {
  it('every table with shop_id has RLS enabled and forced', async () => {
    const r = await c.owner.query(`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r','p')
         and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'shop_id' and not a.attisdropped)`);
    expect(r.rows.length).toBeGreaterThan(15);
    for (const t of r.rows) {
      expect({ t: t.relname, rls: t.relrowsecurity, force: t.relforcerowsecurity }).toEqual({ t: t.relname, rls: true, force: true });
    }
    const shops = await c.owner.query(`select relrowsecurity, relforcerowsecurity from pg_class where relname = 'shops'`);
    expect(shops.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it('the API role is not superuser, not owner and cannot bypass RLS', async () => {
    const r = await c.owner.query(`select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb from pg_roles where rolname = 'vs_app'`);
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false });
    const owners = await c.owner.query(`select count(*)::int n from pg_tables where schemaname = 'public' and tableowner = 'vs_app'`);
    expect(owners.rows[0].n).toBe(0);
    await expect(asApp(null, null, (db) => db.query('set row_security = off; select * from items'))).rejects.toThrow();
    await expect(asApp(null, null, (db) => db.query('set role vs_owner'))).rejects.toThrow();
    await expect(asApp(null, null, (db) => db.query('select * from schema_migrations'))).rejects.toThrow(/permission denied/);
    await expect(asApp(null, null, (db) => db.query('alter table items disable row level security'))).rejects.toThrow();
    await expect(asApp(null, null, (db) => db.query('create table x (id int)'))).rejects.toThrow(/permission denied/);
  });

  it('with no shop context every shop table looks empty', async () => {
    const tables = ['items', 'item_aliases', 'item_stock', 'stock_movements', 'customers', 'customer_ledger', 'bills', 'bill_lines', 'payments', 'expenses', 'supplier_bills', 'supplier_bill_images', 'audit_log', 'applied_ops', 'shops', 'shop_members'];
    for (const t of tables) {
      const n = await asApp(null, null, (db) => db.query(`select count(*)::int n from ${t}`));
      expect({ t, n: n.rows[0].n }).toEqual({ t, n: 0 });
    }
  });

  it('shop A context never sees shop B rows', async () => {
    const tables = ['items', 'item_aliases', 'item_stock', 'stock_movements', 'customers', 'customer_ledger', 'bills', 'bill_lines', 'payments', 'expenses', 'supplier_bills', 'supplier_bill_images', 'audit_log', 'number_series', 'device_series'];
    for (const t of tables) {
      const r = await asApp(A.shopId!, A.userId, (db) => db.query(`select distinct shop_id from ${t}`));
      expect({ t, shops: r.rows.map((x) => x.shop_id) }).toEqual({ t, shops: [A.shopId] });
    }
    const shops = await asApp(A.shopId!, A.userId, (db) => db.query('select id from shops'));
    expect(shops.rows.map((r) => r.id)).toEqual([A.shopId]);
  });

  it('cannot write rows into another shop', async () => {
    const bItem = (await c.su.query('select id from items where shop_id = $1 limit 1', [B.shopId])).rows[0].id;
    await expect(
      asApp(A.shopId!, A.userId, (db) => db.query(`insert into items (id, shop_id, name, unit, price_paise) values ($1, $2, 'x', 'pcs', 1)`, [uuid(), B.shopId])),
    ).rejects.toThrow(/row-level security/);
    await expect(
      asApp(A.shopId!, A.userId, (db) =>
        db.query(`insert into stock_movements (id, shop_id, item_id, delta_milli, reason, user_id, device_id) values ($1,$2,$3,1000,'purchase',$4,$4)`, [uuid(), B.shopId, bItem, A.userId]),
      ),
    ).rejects.toThrow(/row-level security/);
    const upd = await asApp(A.shopId!, A.userId, async (db) => {
      const u = await db.query(`update items set price_paise = 1 where shop_id = $1`, [B.shopId]);
      return u.rowCount;
    });
    expect(upd).toBe(0);
    // moving my row into another shop is blocked by WITH CHECK
    const mine = (await c.su.query('select id from items where shop_id = $1 limit 1', [A.shopId])).rows[0].id;
    await expect(asApp(A.shopId!, A.userId, (db) => db.query('update items set shop_id = $2 where id = $1', [mine, B.shopId]))).rejects.toThrow(/row-level security/);
  });

  it('append-only tables reject update and delete even inside the shop', async () => {
    for (const sql of [
      'update stock_movements set delta_milli = 1',
      'delete from stock_movements',
      'update customer_ledger set amount_paise = 1',
      'delete from bill_lines',
      'update audit_log set action = $$x$$',
      'delete from audit_log',
      'delete from bills',
      'delete from payments',
      'update expenses set amount_paise = 1',
    ]) {
      await expect(asApp(A.shopId!, A.userId, (db) => db.query(sql))).rejects.toThrow();
    }
  });

  it('completed bills cannot be edited, only voided', async () => {
    const bill = (await c.su.query('select id from bills where shop_id = $1 limit 1', [A.shopId])).rows[0].id;
    await expect(asApp(A.shopId!, A.userId, (db) => db.query('update bills set total_paise = 1, subtotal_paise = 1 where id = $1', [bill]))).rejects.toThrow();
    await expect(
      asApp(A.shopId!, A.userId, (db) => db.query(`update bills set status = 'void', voided_at = now(), void_reason = 'x', total_paise = 0 where id = $1`, [bill])),
    ).rejects.toThrow(/only void fields/);
  });

  it('payment amounts cannot change and status moves only forward', async () => {
    const p = (await c.su.query(`select id from payments where shop_id = $1 and status = 'confirmed' limit 1`, [A.shopId])).rows[0].id;
    await expect(asApp(A.shopId!, A.userId, (db) => db.query('update payments set amount_paise = 1 where id = $1', [p]))).rejects.toThrow();
    await expect(asApp(A.shopId!, A.userId, (db) => db.query(`update payments set status = 'pending' where id = $1`, [p]))).rejects.toThrow();
  });

  it('a bill whose lines do not sum to the subtotal is rejected at commit', async () => {
    const db = await app.connect();
    try {
      await db.query('begin');
      await db.query("select set_config('app.shop_id', $1, true)", [A.shopId]);
      const id = uuid();
      await db.query(
        `insert into bills (id, shop_id, doc, status, fy, invoice_no, subtotal_paise, total_paise, created_by, device_id) values ($1,$2,'cash_memo','completed','26-27',$3,500,500,$4,$4)`,
        [id, A.shopId, 'ZZ/26-27/000001', A.userId],
      );
      await expect(db.query('commit')).rejects.toThrow(/no lines|subtotal/);
    } finally {
      db.release();
    }
  });

  it('the audit log hash chain verifies and detects tampering', async () => {
    const v = await caller(c, A)('GET', '/v1/audit/verify');
    expect(v.json()).toMatchObject({ ok: true });
    // tamper as superuser (simulating a DB-level attacker) and check detection
    const su = new pg.Client({ connectionString: c.db.superuser });
    await su.connect();
    await su.query('alter table audit_log disable trigger audit_log_ro');
    await su.query(`update audit_log set action = 'tampered' where id = (select min(id) from audit_log where shop_id = $1)`, [A.shopId]);
    await su.query('alter table audit_log enable trigger audit_log_ro');
    await su.end();
    const v2 = await caller(c, A)('GET', '/v1/audit/verify');
    expect(v2.json().ok).toBe(false);
  });

  it('cached stock and balances always equal the append-only history', async () => {
    const stock = await c.su.query(`
      select s.item_id from item_stock s
       where s.qty_milli <> (select coalesce(sum(delta_milli),0) from stock_movements m where m.item_id = s.item_id)`);
    expect(stock.rows).toEqual([]);
    const n = await c.su.query('select count(*)::int n from item_stock');
    expect(n.rows[0].n).toBeGreaterThan(10);
    const bal = await c.su.query(`
      select c.id from customers c
       where c.balance_paise <> (select coalesce(sum(case when kind = 'debit' then amount_paise else -amount_paise end),0) from customer_ledger l where l.customer_id = c.id)`);
    expect(bal.rows).toEqual([]);
  });

  it('the schema owner is also subject to RLS (FORCE)', async () => {
    const r = await c.owner.query('select count(*)::int n from items');
    expect(r.rows[0].n).toBe(0);
  });

  it('customer and user phone numbers are never stored in plain text', async () => {
    const r = await c.su.query(`select phone_enc from users union all select phone_enc from customers where phone_enc is not null`);
    expect(r.rows.length).toBeGreaterThan(0);
    for (const row of r.rows) expect(Buffer.from(row.phone_enc).toString('latin1')).not.toMatch(/\d{10}/);
  });
});
