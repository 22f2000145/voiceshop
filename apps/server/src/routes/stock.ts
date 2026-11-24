import type { FastifyInstance } from 'fastify';
import { schemas, weightedAvgCost } from '@voiceshop/core';
import { authenticate, idempotent, inShop, parse, type ShopCtx, type Services } from '../context';
import { uuidv7 } from '../lib/crypto';
import { E } from '../lib/errors';

/** Stock in (with weighted average cost), adjustments (damage, expiry, count...), and the daily stock-update list. */

/** Records a purchase: stock up, weighted average cost, audit. Call inside an idempotent or locked transaction. */
export async function receiveStock(ctx: ShopCtx, body: { lines: Array<{ item_id: string; qty_milli: number; unit_cost_paise?: number | undefined }>; supplier_invoice_no?: string | null | undefined; note?: string | null | undefined }) {
  const ids = [...new Set(body.lines.map((l) => l.item_id))];
  const items = new Map((await ctx.db.query('select i.*, coalesce(s.qty_milli,0) as stock from items i left join item_stock s on s.item_id = i.id where i.id = any($1::uuid[]) and i.deleted_at is null for update of i', [ids])).rows.map((r) => [r.id, r]));
  const pid = uuidv7();
  let total = 0;
  for (const l of body.lines) {
    const it = items.get(l.item_id);
    if (!it) throw E.bad('UNKNOWN_ITEM', 'An item was not found.', { item_id: l.item_id });
    if (it.unit === 'pcs' && !it.allow_loose_pcs && l.qty_milli % 1000 !== 0) throw E.bad('WHOLE_PIECES', `${it.name} is counted in whole pieces.`);
    if (l.unit_cost_paise !== undefined) total += Math.round((l.qty_milli * l.unit_cost_paise) / 1000);
  }
  await ctx.db.query(
    `insert into purchases (id, shop_id, supplier_invoice_no, total_paise, note, user_id, device_id) values ($1,$2,$3,$4,$5,$6,$7)`,
    [pid, ctx.shopId, body.supplier_invoice_no ?? null, total, body.note ?? null, ctx.userId, ctx.deviceId],
  );
  for (const l of body.lines) {
    const it = items.get(l.item_id)!;
    if (l.unit_cost_paise !== undefined) {
      const avg = weightedAvgCost(it.stock, it.avg_cost_paise, l.qty_milli, l.unit_cost_paise);
      await ctx.db.query('update items set avg_cost_paise = $2, version = version + 1, updated_at = now() where id = $1', [it.id, avg]);
      it.avg_cost_paise = avg;
    }
    await ctx.db.query(
      `insert into stock_movements (id, shop_id, item_id, delta_milli, reason, ref_type, ref_id, unit_cost_paise, user_id, device_id)
       values ($1,$2,$3,$4,'purchase','purchase',$5,$6,$7,$8)`,
      [uuidv7(), ctx.shopId, it.id, l.qty_milli, pid, l.unit_cost_paise ?? null, ctx.userId, ctx.deviceId],
    );
    it.stock += l.qty_milli;
  }
  await ctx.audit('stock.in', 'purchase', pid, null, { lines: body.lines.length, total_paise: total });
  return { pid, total };
}

export default async function stockRoutes(app: FastifyInstance, svc: Services) {
  app.addHook('preHandler', async (req) => {
    await authenticate(svc, req);
  });

  // ---------------- Stock ----------------
  app.post('/stock/in', async (req, reply) => {
    const body = parse(schemas.StockIn, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('stock.in');
      const out = await idempotent(ctx, body.client_id, 'stock.in', body, async () => {
        const { pid, total } = await receiveStock(ctx, body);
        return { purchase_id: pid, total_paise: ctx.can('cost.view') ? total : undefined };
      });
      reply.code(201);
      return out;
    });
  });

  app.post('/stock/adjust', async (req, reply) => {
    const body = parse(schemas.StockAdjust, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('stock.adjust');
      const out = await idempotent(ctx, body.client_id, 'stock.adjust', body, async () => {
        const it = (await ctx.db.query('select i.*, coalesce(s.qty_milli,0) as stock from items i left join item_stock s on s.item_id = i.id where i.id = $1 and i.deleted_at is null for update of i', [body.item_id])).rows[0];
        if (!it) throw E.notFound('Item');
        let delta: number;
        if (body.reason === 'count_adjust') {
          if (body.counted_milli === undefined || body.qty_milli !== undefined) throw E.bad('VALIDATION', 'Give the counted quantity.');
          delta = body.counted_milli - it.stock;
        } else {
          if (body.qty_milli === undefined || body.counted_milli !== undefined) throw E.bad('VALIDATION', 'Give the quantity lost.');
          delta = -body.qty_milli;
        }
        if (it.unit === 'pcs' && !it.allow_loose_pcs && delta % 1000 !== 0) throw E.bad('WHOLE_PIECES', 'Use whole pieces.');
        const mid = uuidv7();
        if (delta !== 0)
          await ctx.db.query(
            `insert into stock_movements (id, shop_id, item_id, delta_milli, reason, ref_type, unit_cost_paise, note, user_id, device_id)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [mid, ctx.shopId, it.id, delta, body.reason, body.reason === 'count_adjust' ? 'count' : 'manual', it.avg_cost_paise, body.note ?? null, ctx.userId, ctx.deviceId],
          );
        if (body.reason === 'count_adjust') await ctx.db.query('update items set needs_count = false where id = $1', [it.id]);
        const valuePaise = it.avg_cost_paise ? Math.round((Math.abs(delta) * it.avg_cost_paise) / 1000) : null;
        await ctx.audit('stock.adjust', 'item', it.id, { stock_milli: it.stock }, { stock_milli: it.stock + delta, reason: body.reason, value_paise: valuePaise });
        return { movement_id: delta !== 0 ? mid : null, delta_milli: delta, stock_milli: it.stock + delta };
      });
      reply.code(201);
      return out;
    });
  });

  app.get('/stock/update', async (req) =>
    inShop(svc, req, async (ctx) => {
      const r = await ctx.db.query(
        `with sales as (
           select item_id, -sum(delta_milli) as sold14 from stock_movements
            where reason in ('sale','sale_return','void_reversal') and occurred_at > now() - interval '14 days' group by item_id)
         select i.id, i.name, i.unit, i.low_level_milli, i.needs_count, coalesce(s.qty_milli,0) as stock_milli,
                coalesce(x.sold14, 0) as sold_14d_milli
           from items i left join item_stock s on s.item_id = i.id left join sales x on x.item_id = i.id
          where i.deleted_at is null order by i.name`,
      );
      const out = { out_of_stock: [] as any[], finishing_soon: [] as any[], below_low_level: [] as any[], not_sold_14d: [] as any[], needs_count: [] as any[] };
      for (const i of r.rows) {
        const perDay = i.sold_14d_milli / 14;
        const daysLeft = perDay > 0 ? i.stock_milli / perDay : null;
        const row = { id: i.id, name: i.name, unit: i.unit, stock_milli: i.stock_milli, days_left: daysLeft === null ? null : Math.floor(daysLeft) };
        if (i.stock_milli <= 0) out.out_of_stock.push(row);
        else if (daysLeft !== null && daysLeft <= 7) out.finishing_soon.push(row);
        else if (i.stock_milli <= i.low_level_milli) out.below_low_level.push(row);
        if (i.sold_14d_milli <= 0 && i.stock_milli > 0) out.not_sold_14d.push(row);
        if (i.needs_count) out.needs_count.push(row);
      }
      return out;
    }),
  );
}
