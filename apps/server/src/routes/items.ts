import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { matchItem, normalise, schemas, STARTER_ITEMS, type StarterItem } from '@voiceshop/core';
import { authenticate, IdParam, inShop, parse, type ShopCtx, type Services } from '../context';
import { uuidv7 } from '../lib/crypto';
import { E, isUniqueViolation } from '../lib/errors';

/** Catalogue: items, their spoken aliases, pack sizes, price history and stock movements. */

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

const STARTER_NAMES = new Set(STARTER_ITEMS.map((i) => i.name.toLowerCase()));
const STARTER_BY_KEY = new Map(STARTER_ITEMS.map((i) => [i.key, i]));

/** The shop's own item that is the same thing under another spelling ("Aataa" = Atta loose), if any. */
function sameThing<T extends { name: string; unit: string }>(it: StarterItem, own: T[]): T | undefined {
  return own.find((o) => o.unit === it.unit && (matchItem(o.name, [{ id: it.key, name: it.name, aliases: it.aliases }]).best?.score ?? 0) >= 0.95);
}

const AliasParam = z.strictObject({ id: z.uuid(), aliasId: z.uuid() });

export default async function itemRoutes(app: FastifyInstance, svc: Services) {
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

  // ---------------- Starter catalogue ----------------
  app.get('/catalogue/starter', async (req) => {
    const { shop_type } = parse(schemas.StarterQuery, req.query);
    return inShop(svc, req, async (ctx) => {
      const own = (await ctx.db.query('select name, unit from items where shop_id = $1 and deleted_at is null', [ctx.shopId])).rows;
      const names = new Set(own.map((x) => x.name.toLowerCase()));
      const list = STARTER_ITEMS.filter((i) => i.shop_type === shop_type);
      // starter items themselves are never "lookalikes" of each other
      const typed = own.filter((x) => !STARTER_NAMES.has(x.name.toLowerCase()));
      return {
        items: list.map((i) => {
          const already = names.has(i.name.toLowerCase());
          return { ...i, already_added: already, similar_to: already ? null : sameThing(i, typed)?.name ?? null };
        }),
      };
    });
  });

  app.post('/catalogue/starter/import', async (req) => {
    const body = parse(schemas.StarterImport, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('item.create');
      await ctx.require('item.price'); // a bulk import sets many prices at once: not for staff
      const n = await ctx.db.query('select count(*)::int n from items where shop_id = $1 and deleted_at is null', [ctx.shopId]);
      if (n.rows[0].n + body.items.length > 20000) throw E.conflict('ITEM_LIMIT', 'Item limit reached.');
      const added: string[] = [];
      const skipped: string[] = [];
      for (const pick of body.items) {
        const it = STARTER_BY_KEY.get(pick.key);
        if (!it) throw E.bad('UNKNOWN_ITEM', 'This item is not in the starter list.');
        const id = uuidv7();
        const ins = await ctx.db.query(
          `insert into items (id, shop_id, name, category, unit, price_paise, updated_by) values ($1,$2,$3,$4,$5,$6,$7)
           on conflict (shop_id, lower(name)) where deleted_at is null do nothing`,
          [id, ctx.shopId, it.name, it.category, it.unit, pick.price_paise, ctx.userId],
        );
        if (!ins.rowCount) {
          skipped.push(it.name); // the shop already has it: never overwrite its price
          continue;
        }
        for (const a of new Set([it.name, ...it.aliases].map((x) => normalise(x))))
          await ctx.db.query(`insert into item_aliases (id, shop_id, item_id, alias_norm, source) values ($1,$2,$3,$4,'catalogue')`, [uuidv7(), ctx.shopId, id, a]);
        for (const u of it.units)
          await ctx.db.query('insert into item_units (id, shop_id, item_id, name, factor_milli) values ($1,$2,$3,$4,$5)', [uuidv7(), ctx.shopId, id, u.name, u.factor_milli]);
        added.push(it.name);
        await ctx.audit('item.create', 'item', id, null, { source: 'starter', key: it.key, name: it.name, price_paise: pick.price_paise });
      }
      // Items the shop already has gain pack sizes they lack (e.g. kg for oil). Their own sizes and prices are never changed.
      const own = await ctx.db.query('select id, name, lower(name) as n, unit from items where shop_id = $1 and deleted_at is null', [ctx.shopId]);
      const types = new Set(body.items.map((p) => STARTER_BY_KEY.get(p.key)!.shop_type));
      for (const it of STARTER_ITEMS) {
        if (!it.units.length || !types.has(it.shop_type)) continue;
        const mine = own.rows.find((x) => x.n === it.name.toLowerCase() && x.unit === it.unit) ?? sameThing(it, own.rows.filter((x) => !STARTER_NAMES.has(x.n)));
        if (!mine) continue;
        const got: string[] = [];
        for (const u of it.units) {
          const r = await ctx.db.query('insert into item_units (id, shop_id, item_id, name, factor_milli) values ($1,$2,$3,$4,$5) on conflict (item_id, name) do nothing', [uuidv7(), ctx.shopId, mine.id, u.name, u.factor_milli]);
          if (r.rowCount) got.push(u.name);
        }
        if (got.length) await ctx.audit('item.update', 'item', mine.id, null, { source: 'starter', units_added: got });
      }
      return { added: added.length, skipped };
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
}
