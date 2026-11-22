import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { normalise, schemas } from '@voiceshop/core';
import { authenticate, IdParam, idempotent, inShop, parse, type ShopCtx, type Services } from '../context';
import { hmac, uuidv7 } from '../lib/crypto';
import { E } from '../lib/errors';
import { maskPhone } from './shops';

export function itemOut(row: any, showCost: boolean) {
  const o: Record<string, unknown> = {
    id: row.id, name: row.name, category: row.category, unit: row.unit, allow_loose_pcs: row.allow_loose_pcs,
    price_paise: row.price_paise, mrp_paise: row.mrp_paise, barcode: row.barcode, low_level_milli: row.low_level_milli,
    is_example: row.is_example, needs_details: row.needs_details, needs_count: row.needs_count, version: row.version,
    stock_milli: row.stock_milli ?? 0, archived: !!row.deleted_at, updated_at: row.updated_at,
    aliases: row.aliases ?? [], units: row.units ?? [],
  };
  if (showCost) o.cost_paise = row.avg_cost_paise;
  return o;
}

const ITEM_SELECT = `
  select i.*, coalesce(s.qty_milli, 0) as stock_milli,
    coalesce((select json_agg(json_build_object('id', a.id, 'alias', a.alias_norm, 'source', a.source) order by a.alias_norm)
              from item_aliases a where a.item_id = i.id), '[]') as aliases,
    coalesce((select json_agg(json_build_object('name', u.name, 'factor_milli', u.factor_milli) order by u.name)
              from item_units u where u.item_id = i.id), '[]') as units
  from items i left join item_stock s on s.item_id = i.id and s.shop_id = i.shop_id`;

async function loadItem(ctx: ShopCtx, id: string, lock = false) {
  const r = await ctx.db.query(`${ITEM_SELECT} where i.id = $1 ${lock ? 'for update of i' : ''}`, [id]);
  if (!r.rows[0]) throw E.notFound('Item');
  return r.rows[0];
}

function isUniqueViolation(e: unknown, index: string) {
  return typeof e === 'object' && e !== null && (e as any).code === '23505' && String((e as any).constraint) === index;
}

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

const AliasParam = z.strictObject({ id: z.uuid(), aliasId: z.uuid() });

export default async function catalogueRoutes(app: FastifyInstance, svc: Services) {
  app.addHook('preHandler', async (req) => {
    await authenticate(svc, req);
  });

  // ---------------- Items ----------------
  app.get('/items', async (req) => {
    const q = parse(schemas.ListQuery, req.query);
    return inShop(svc, req, async (ctx) => {
      const where = [q.include_archived === 'true' ? 'true' : 'i.deleted_at is null'];
      const args: unknown[] = [];
      if (q.q) {
        args.push(`%${q.q.replace(/[\\%_]/g, (m) => '\\' + m)}%`);
        where.push(`(i.name ilike $${args.length} or exists (select 1 from item_aliases a where a.item_id = i.id and a.alias_norm ilike $${args.length}))`);
      }
      args.push(Math.min(q.limit === 50 ? 2000 : q.limit, 2000));
      const r = await ctx.db.query(`${ITEM_SELECT} where ${where.join(' and ')} order by i.name limit $${args.length}`, args);
      return { items: r.rows.map((x) => itemOut(x, ctx.can('cost.view'))) };
    });
  });

  app.get('/items/:id', async (req) => {
    const { id } = parse(IdParam, req.params);
    return inShop(svc, req, async (ctx) => {
      const it = await loadItem(ctx, id);
      const hist = ctx.can('cost.view') || ctx.can('item.price')
        ? (await ctx.db.query('select old_paise, new_paise, changed_at from item_price_history where item_id = $1 order by changed_at desc limit 20', [id])).rows
        : [];
      return { item: itemOut(it, ctx.can('cost.view')), price_history: hist };
    });
  });

  app.post('/items', async (req, reply) => {
    const body = parse(schemas.ItemCreate, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('item.create');
      if (body.cost_paise != null && !ctx.can('cost.view')) throw E.forbidden('You cannot set purchase price.');
      const n = await ctx.db.query('select count(*)::int n from items where shop_id = $1 and deleted_at is null', [ctx.shopId]);
      if (n.rows[0].n >= 20000) throw E.conflict('ITEM_LIMIT', 'Item limit reached.');
      const id = uuidv7();
      try {
        await ctx.db.query('savepoint item_ins');
        await ctx.db.query(
          `insert into items (id, shop_id, name, category, unit, allow_loose_pcs, price_paise, mrp_paise, avg_cost_paise, barcode,
                              low_level_milli, needs_details, updated_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [id, ctx.shopId, body.name, body.category ?? null, body.unit, body.allow_loose_pcs ?? false, body.price_paise, body.mrp_paise ?? null,
            body.cost_paise ?? null, body.barcode ?? null, body.low_level_milli ?? 0, body.needs_details ?? false, ctx.userId],
        );
        await ctx.db.query('release savepoint item_ins');
      } catch (e) {
        await ctx.db.query('rollback to savepoint item_ins');
        if (isUniqueViolation(e, 'items_shop_name_uq')) {
          const ex = await ctx.db.query('select id from items where shop_id = $1 and lower(name) = lower($2) and deleted_at is null', [ctx.shopId, body.name]);
          throw E.conflict('DUPLICATE_ITEM', 'An item with this name already exists.', { existing_id: ex.rows[0]?.id });
        }
        if (isUniqueViolation(e, 'items_shop_barcode_uq')) throw E.conflict('DUPLICATE_BARCODE', 'Another item has this barcode.');
        throw e;
      }
      const aliases = [...new Set([body.name, ...(body.aliases ?? [])].map((a) => normalise(a)).filter((a) => a.length > 0 && a.length <= 40))];
      for (const a of aliases)
        await ctx.db.query(`insert into item_aliases (id, shop_id, item_id, alias_norm, source) values ($1,$2,$3,$4,'user') on conflict do nothing`, [uuidv7(), ctx.shopId, id, a]);
      for (const u of body.units ?? [])
        await ctx.db.query(`insert into item_units (id, shop_id, item_id, name, factor_milli) values ($1,$2,$3,$4,$5) on conflict do nothing`, [uuidv7(), ctx.shopId, id, u.name, u.factor_milli]);
      if (body.opening_stock_milli) {
        if (body.unit === 'pcs' && !body.allow_loose_pcs && body.opening_stock_milli % 1000 !== 0) throw E.bad('WHOLE_PIECES', 'Stock must be whole pieces.');
        await ctx.db.query(
          `insert into stock_movements (id, shop_id, item_id, delta_milli, reason, ref_type, unit_cost_paise, user_id, device_id)
           values ($1,$2,$3,$4,'opening','manual',$5,$6,$7)`,
          [uuidv7(), ctx.shopId, id, body.opening_stock_milli, body.cost_paise ?? null, ctx.userId, ctx.deviceId],
        );
      }
      const it = await loadItem(ctx, id);
      await ctx.audit('item.create', 'item', id, null, itemOut(it, true));
      reply.code(201);
      return { item: itemOut(it, ctx.can('cost.view')) };
    });
  });

  app.patch('/items/:id', async (req) => {
    const { id } = parse(IdParam, req.params);
    const body = parse(schemas.ItemUpdate, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('item.edit');
      const before = await loadItem(ctx, id, true);
      if (before.deleted_at) throw E.conflict('ARCHIVED', 'This item is archived.');
      if (body.expected_version !== undefined && body.expected_version !== before.version)
        throw E.conflict('VERSION_CONFLICT', 'Someone else changed this item. Reload and try again.', { version: before.version });
      const priceChanged = body.price_paise !== undefined && body.price_paise !== before.price_paise;
      if (priceChanged) await ctx.require('item.price');
      if (body.cost_paise !== undefined && !ctx.can('cost.view')) throw E.forbidden('You cannot change purchase price.');
      const n = {
        name: body.name ?? before.name,
        price_paise: body.price_paise ?? before.price_paise,
        mrp_paise: body.mrp_paise === undefined ? before.mrp_paise : body.mrp_paise,
        avg_cost_paise: body.cost_paise === undefined ? before.avg_cost_paise : body.cost_paise,
        category: body.category === undefined ? before.category : body.category,
        barcode: body.barcode === undefined ? before.barcode : body.barcode,
        low_level_milli: body.low_level_milli ?? before.low_level_milli,
        allow_loose_pcs: body.allow_loose_pcs ?? before.allow_loose_pcs,
        needs_details: body.needs_details ?? before.needs_details,
      };
      try {
        await ctx.db.query('savepoint item_upd');
        await ctx.db.query(
          `update items set name=$2, price_paise=$3, mrp_paise=$4, avg_cost_paise=$5, category=$6, barcode=$7, low_level_milli=$8,
                  allow_loose_pcs=$9, needs_details=$10, version = version + 1, updated_at = now(), updated_by = $11 where id = $1`,
          [id, n.name, n.price_paise, n.mrp_paise, n.avg_cost_paise, n.category, n.barcode, n.low_level_milli, n.allow_loose_pcs, n.needs_details, ctx.userId],
        );
        await ctx.db.query('release savepoint item_upd');
      } catch (e) {
        await ctx.db.query('rollback to savepoint item_upd');
        if (isUniqueViolation(e, 'items_shop_name_uq')) throw E.conflict('DUPLICATE_ITEM', 'An item with this name already exists.');
        if (isUniqueViolation(e, 'items_shop_barcode_uq')) throw E.conflict('DUPLICATE_BARCODE', 'Another item has this barcode.');
        throw e;
      }
      if (body.name && normalise(body.name) !== normalise(before.name))
        await ctx.db.query(`insert into item_aliases (id, shop_id, item_id, alias_norm, source) values ($1,$2,$3,$4,'user') on conflict do nothing`, [uuidv7(), ctx.shopId, id, normalise(body.name)]);
      if (body.units) {
        await ctx.db.query('delete from item_units where item_id = $1', [id]);
        for (const u of body.units)
          await ctx.db.query(`insert into item_units (id, shop_id, item_id, name, factor_milli) values ($1,$2,$3,$4,$5) on conflict do nothing`, [uuidv7(), ctx.shopId, id, u.name, u.factor_milli]);
      }
      if (priceChanged) {
        await ctx.db.query(`insert into item_price_history (id, shop_id, item_id, old_paise, new_paise, changed_by) values ($1,$2,$3,$4,$5,$6)`, [
          uuidv7(), ctx.shopId, id, before.price_paise, n.price_paise, ctx.userId,
        ]);
        await ctx.audit('item.price_change', 'item', id, { price_paise: before.price_paise }, { price_paise: n.price_paise });
      }
      const after = await loadItem(ctx, id);
      await ctx.audit('item.update', 'item', id, itemOut(before, true), itemOut(after, true));
      return { item: itemOut(after, ctx.can('cost.view')) };
    });
  });

  app.post('/items/:id/archive', async (req) => {
    const { id } = parse(IdParam, req.params);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('item.archive');
      const r = await ctx.db.query('update items set deleted_at = now(), version = version + 1 where id = $1 and deleted_at is null returning id', [id]);
      if (!r.rowCount) throw E.notFound('Item');
      await ctx.audit('item.archive', 'item', id);
      return { ok: true };
    });
  });

  app.post('/items/:id/aliases', async (req, reply) => {
    const { id } = parse(IdParam, req.params);
    const body = parse(schemas.AliasAdd, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('item.create');
      const it = await loadItem(ctx, id);
      if (it.deleted_at) throw E.conflict('ARCHIVED', 'This item is archived.');
      const norm = normalise(body.alias);
      if (!norm || norm.length > 40) throw E.bad('BAD_ALIAS', 'That name cannot be used.');
      const cnt = await ctx.db.query('select count(*)::int n from item_aliases where item_id = $1', [id]);
      if (cnt.rows[0].n >= 30) throw E.conflict('ALIAS_LIMIT', 'This item has too many names.');
      const r = await ctx.db.query(
        `insert into item_aliases (id, shop_id, item_id, alias_norm, source) values ($1,$2,$3,$4,$5) on conflict do nothing returning id`,
        [uuidv7(), ctx.shopId, id, norm, body.source],
      );
      if (r.rowCount) await ctx.audit('item.alias_add', 'item', id, null, { alias: norm, source: body.source });
      reply.code(201);
      return { alias: norm };
    });
  });

  app.delete('/items/:id/aliases/:aliasId', async (req) => {
    const { id, aliasId } = parse(AliasParam, req.params);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('item.edit');
      const r = await ctx.db.query('delete from item_aliases where id = $1 and item_id = $2 returning alias_norm', [aliasId, id]);
      if (!r.rowCount) throw E.notFound('Alias');
      await ctx.audit('item.alias_remove', 'item', id, { alias: r.rows[0].alias_norm }, null);
      return { ok: true };
    });
  });

  app.get('/items/:id/movements', async (req) => {
    const { id } = parse(IdParam, req.params);
    return inShop(svc, req, async (ctx) => {
      await loadItem(ctx, id);
      const r = await ctx.db.query(
        `select id, delta_milli, reason, ref_type, ref_id, note, occurred_at, user_id ${ctx.can('cost.view') ? ', unit_cost_paise' : ''}
           from stock_movements where item_id = $1 order by occurred_at desc limit 100`,
        [id],
      );
      return { movements: r.rows };
    });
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
