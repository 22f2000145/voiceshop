import type { FastifyInstance } from 'fastify';
import { schemas } from '@voiceshop/core';
import { authenticate, IdParam, idempotent, inShop, parse, type ShopCtx, type Services } from '../context';
import { hmac, uuidv7 } from '../lib/crypto';
import { E, isUniqueViolation } from '../lib/errors';
import { maskPhone } from './shops';

/** Customers and their khata (udhaar ledger): opening balance, payments received, erase on request. */

export function customerPhoneHash(svc: Services, shopId: string, phone: string) {
  // keyed per shop so the same customer cannot be linked across shops
  return hmac(svc.phonePepper, `customer:${shopId}:${phone}`);
}

function customerOut(svc: Services, row: any, full: boolean) {
  let phone: string | null = null;
  if (row.phone_enc && full) phone = svc.cipher.decrypt(`customer:${row.shop_id}`, row.phone_enc);
  return {
    id: row.id, name: row.name, nickname: row.nickname, area: row.area, balance_paise: row.balance_paise,
    credit_limit_paise: row.credit_limit_paise, is_example: row.is_example, anonymised: !!row.anonymised_at,
    phone_masked: row.phone_last4 ? maskPhone(row.phone_last4) : null, ...(full ? { phone } : {}),
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

export const OPENING_NOTE = 'Purana baaki (paper khata)';

async function insertOpening(ctx: ShopCtx, customerId: string, amount: number, note: string | null) {
  try {
    await ctx.db.query('savepoint opening_ins');
    await ctx.db.query(
      `insert into customer_ledger (id, shop_id, customer_id, kind, amount_paise, note, is_opening, user_id, device_id)
       values ($1,$2,$3,'debit',$4,$5,true,$6,$7)`,
      [uuidv7(), ctx.shopId, customerId, amount, note ?? OPENING_NOTE, ctx.userId, ctx.deviceId],
    );
    await ctx.db.query('release savepoint opening_ins');
  } catch (e) {
    await ctx.db.query('rollback to savepoint opening_ins');
    if (isUniqueViolation(e, 'customer_ledger_opening_uq')) throw E.conflict('OPENING_EXISTS', 'Opening balance was already entered for this customer.');
    throw e;
  }
}

export default async function customerRoutes(app: FastifyInstance, svc: Services) {
  app.addHook('preHandler', async (req) => {
    await authenticate(svc, req);
  });

  // ---------------- Customers ----------------
  app.get('/customers', async (req) => {
    const q = parse(schemas.ListQuery, req.query);
    return inShop(svc, req, async (ctx) => {
      const args: unknown[] = [];
      let where = 'deleted_at is null';
      if (q.q) {
        args.push(`%${q.q.replace(/[\\%_]/g, (m) => '\\' + m)}%`);
        where += ` and (name ilike $1 or nickname ilike $1 or area ilike $1)`;
      }
      args.push(q.limit === 50 ? 2000 : q.limit);
      const r = await ctx.db.query(`select * from customers where ${where} order by name limit $${args.length}`, args);
      return { customers: r.rows.map((c) => customerOut(svc, c, false)) };
    });
  });

  app.get('/customers/:id', async (req) => {
    const { id } = parse(IdParam, req.params);
    return inShop(svc, req, async (ctx) => {
      const c = (await ctx.db.query('select * from customers where id = $1 and deleted_at is null', [id])).rows[0];
      if (!c) throw E.notFound('Customer');
      return { customer: customerOut(svc, c, ctx.can('customer.edit')) };
    });
  });

  app.post('/customers', async (req, reply) => {
    const body = parse(schemas.CustomerCreate, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('customer.create');
      if (body.credit_limit_paise != null && !ctx.can('customer.credit_limit')) throw E.forbidden('You cannot set credit limits.');
      if (body.opening_balance_paise != null) await ctx.require('customer.edit');
      const id = uuidv7();
      const ph = body.phone ? customerPhoneHash(svc, ctx.shopId, body.phone) : null;
      if (ph) {
        const dup = await ctx.db.query('select id from customers where phone_hash = $1 and deleted_at is null', [ph]);
        if (dup.rowCount) throw E.conflict('DUPLICATE_CUSTOMER', 'A customer with this phone already exists.', { existing_id: dup.rows[0].id });
      }
      const limit = body.credit_limit_paise ?? (schemas.ShopSettings.parse(ctx.settings).default_credit_limit_paise);
      await ctx.db.query(
        `insert into customers (id, shop_id, name, nickname, area, phone_hash, phone_enc, phone_last4, credit_limit_paise)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, ctx.shopId, body.name, body.nickname ?? null, body.area ?? null, ph, body.phone ? svc.cipher.encrypt(`customer:${ctx.shopId}`, body.phone) : null,
          body.phone ? body.phone.slice(-4) : null, limit],
      );
      if (body.opening_balance_paise != null) await insertOpening(ctx, id, body.opening_balance_paise, null);
      const c = (await ctx.db.query('select * from customers where id = $1', [id])).rows[0];
      await ctx.audit('customer.create', 'customer', id, null, {
        name: c.name, credit_limit_paise: limit, ...(body.opening_balance_paise != null ? { opening_balance_paise: body.opening_balance_paise } : {}),
      });
      reply.code(201);
      return { customer: customerOut(svc, c, ctx.can('customer.edit')) };
    });
  });

  app.patch('/customers/:id', async (req) => {
    const { id } = parse(IdParam, req.params);
    const body = parse(schemas.CustomerUpdate, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('customer.edit');
      const b = (await ctx.db.query('select * from customers where id = $1 and deleted_at is null for update', [id])).rows[0];
      if (!b) throw E.notFound('Customer');
      if (b.anonymised_at) throw E.conflict('ANONYMISED', 'This customer was deleted.');
      if (body.credit_limit_paise !== undefined) await ctx.require('customer.credit_limit');
      let ph = b.phone_hash, enc = b.phone_enc, last4 = b.phone_last4;
      if (body.phone !== undefined) {
        ph = body.phone ? customerPhoneHash(svc, ctx.shopId, body.phone) : null;
        enc = body.phone ? svc.cipher.encrypt(`customer:${ctx.shopId}`, body.phone) : null;
        last4 = body.phone ? body.phone.slice(-4) : null;
        if (ph) {
          const dup = await ctx.db.query('select id from customers where phone_hash = $1 and id <> $2 and deleted_at is null', [ph, id]);
          if (dup.rowCount) throw E.conflict('DUPLICATE_CUSTOMER', 'A customer with this phone already exists.');
        }
      }
      const c = (
        await ctx.db.query(
          `update customers set name=$2, nickname=$3, area=$4, phone_hash=$5, phone_enc=$6, phone_last4=$7, credit_limit_paise=$8,
                  version = version + 1, updated_at = now() where id = $1 returning *`,
          [id, body.name ?? b.name, body.nickname === undefined ? b.nickname : body.nickname, body.area === undefined ? b.area : body.area,
            ph, enc, last4, body.credit_limit_paise === undefined ? b.credit_limit_paise : body.credit_limit_paise],
        )
      ).rows[0];
      await ctx.audit('customer.update', 'customer', id,
        { name: b.name, credit_limit_paise: b.credit_limit_paise, phone_changed: false },
        { name: c.name, credit_limit_paise: c.credit_limit_paise, phone_changed: body.phone !== undefined });
      return { customer: customerOut(svc, c, true) };
    });
  });

  app.get('/customers/:id/ledger', async (req) => {
    const { id } = parse(IdParam, req.params);
    return inShop(svc, req, async (ctx) => {
      const c = (await ctx.db.query('select * from customers where id = $1', [id])).rows[0];
      if (!c) throw E.notFound('Customer');
      const r = await ctx.db.query(
        `select l.id, l.kind, l.amount_paise, l.bill_id, l.payment_id, l.note, l.is_opening, l.occurred_at, b.invoice_no
           from customer_ledger l left join bills b on b.id = l.bill_id
          where l.customer_id = $1 order by l.occurred_at desc, l.id desc limit 500`,
        [id],
      );
      return { customer: customerOut(svc, c, false), entries: r.rows };
    });
  });

  /** Opening udhaar from the paper khata, for a customer added before it was entered. Once per customer. */
  app.post('/customers/:id/opening', async (req, reply) => {
    const { id } = parse(IdParam, req.params);
    const body = parse(schemas.KhataOpening, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('customer.edit');
      const out = await idempotent(ctx, body.client_id, 'khata.opening', { id, ...body }, async () => {
        const c = (await ctx.db.query('select * from customers where id = $1 and deleted_at is null for update', [id])).rows[0];
        if (!c) throw E.notFound('Customer');
        if (c.anonymised_at) throw E.conflict('ANONYMISED', 'This customer was deleted.');
        await insertOpening(ctx, id, body.amount_paise, body.note ?? null);
        const bal = (await ctx.db.query('select balance_paise from customers where id = $1', [id])).rows[0].balance_paise;
        await ctx.audit('khata.opening', 'customer', id, { balance_paise: c.balance_paise }, { balance_paise: bal, amount_paise: body.amount_paise });
        return { old_balance_paise: c.balance_paise, new_balance_paise: bal };
      });
      reply.code(201);
      return out;
    });
  });

  /** Udhaar payment received ("Verma ji ne 500 diye"). */
  app.post('/customers/:id/payments', async (req, reply) => {
    const { id } = parse(IdParam, req.params);
    const body = parse(schemas.KhataPayment, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('khata.payment');
      const out = await idempotent(ctx, body.client_id, 'khata.payment', { id, ...body }, async () => {
        const c = (await ctx.db.query('select * from customers where id = $1 and deleted_at is null for update', [id])).rows[0];
        if (!c) throw E.notFound('Customer');
        const pid = uuidv7();
        await ctx.db.query(
          `insert into payments (id, shop_id, customer_id, mode, amount_paise, status, confirmed_by, confirmed_at, user_id, device_id)
           values ($1,$2,$3,$4,$5,'confirmed',$6, now(),$6,$7)`,
          [pid, ctx.shopId, id, body.mode, body.amount_paise, ctx.userId, ctx.deviceId],
        );
        await ctx.db.query(
          `insert into customer_ledger (id, shop_id, customer_id, kind, amount_paise, payment_id, note, user_id, device_id)
           values ($1,$2,$3,'credit',$4,$5,$6,$7,$8)`,
          [uuidv7(), ctx.shopId, id, body.amount_paise, pid, body.note ?? null, ctx.userId, ctx.deviceId],
        );
        const bal = (await ctx.db.query('select balance_paise from customers where id = $1', [id])).rows[0].balance_paise;
        await ctx.audit('khata.payment', 'customer', id, { balance_paise: c.balance_paise }, { balance_paise: bal, amount_paise: body.amount_paise, mode: body.mode });
        return { payment_id: pid, old_balance_paise: c.balance_paise, new_balance_paise: bal };
      });
      reply.code(201);
      return out;
    });
  });

  /** Erase a customer's personal data on request; keep anonymous ledger totals the books need. */
  app.post('/customers/:id/erase', async (req) => {
    const { id } = parse(IdParam, req.params);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('customer.erase');
      const r = await ctx.db.query(
        `update customers set name = 'Deleted customer', nickname = null, area = null, phone_hash = null, phone_enc = null, phone_last4 = null,
                anonymised_at = now(), version = version + 1, updated_at = now()
          where id = $1 and anonymised_at is null returning id`,
        [id],
      );
      if (!r.rowCount) throw E.notFound('Customer');
      await ctx.db.query(`insert into data_requests (id, shop_id, user_id, kind, subject_id, status, done_at) values ($1,$2,$3,'erase_customer',$4,'done',now())`, [
        uuidv7(), ctx.shopId, ctx.userId, id,
      ]);
      await ctx.audit('customer.erase', 'customer', id);
      return { ok: true };
    });
  });
}
