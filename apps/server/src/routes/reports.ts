import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { schemas } from '@voiceshop/core';
import { authenticate, inShop, parse, type Services } from '../context';
import { uuidv7 } from '../lib/crypto';
import { AppError, E } from '../lib/errors';

const IST_MS = 330 * 60_000;

/** [from, to) in UTC for an IST calendar period. */
export function periodRange(p: z.infer<typeof schemas.ReportQuery>, now: Date): { from: Date; to: Date } {
  const ist = new Date(now.getTime() + IST_MS);
  const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d) - IST_MS);
  const y = ist.getUTCFullYear(), m = ist.getUTCMonth(), d = ist.getUTCDate();
  const today = day(y, m, d);
  const tomorrow = day(y, m, d + 1);
  const dow = (ist.getUTCDay() + 6) % 7; // Monday = 0
  switch (p.period) {
    case 'today': return { from: today, to: tomorrow };
    case 'yesterday': return { from: day(y, m, d - 1), to: today };
    case '7d': return { from: day(y, m, d - 6), to: tomorrow };
    case '30d': return { from: day(y, m, d - 29), to: tomorrow };
    case 'this_week': return { from: day(y, m, d - dow), to: tomorrow };
    case 'last_week': return { from: day(y, m, d - dow - 7), to: day(y, m, d - dow) };
    case 'this_month': return { from: day(y, m, 1), to: tomorrow };
    case 'last_month': return { from: day(y, m - 1, 1), to: day(y, m, 1) };
    case 'fy': { const start = m >= 3 ? y : y - 1; return { from: day(start, 3, 1), to: tomorrow }; }
    case 'custom': {
      if (!p.from || !p.to) throw E.bad('VALIDATION', 'Give from and to dates.');
      const [fy, fm, fd] = p.from.split('-').map(Number) as [number, number, number];
      const [ty, tm, td] = p.to.split('-').map(Number) as [number, number, number];
      const from = day(fy, fm - 1, fd), to = day(ty, tm - 1, td + 1);
      if (to <= from) throw E.bad('VALIDATION', 'The end date is before the start date.');
      if (to.getTime() - from.getTime() > 400 * 86400_000) throw E.bad('VALIDATION', 'Choose at most 400 days.');
      return { from, to };
    }
  }
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Neutralise spreadsheet formula injection.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) || s.startsWith("'") ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]!);
  return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n';
}

const EXPORTS: Record<string, string> = {
  items: `select i.id, i.name, i.category, i.unit, i.price_paise, i.mrp_paise, i.avg_cost_paise, i.barcode, coalesce(s.qty_milli,0) as stock_milli, i.deleted_at
            from items i left join item_stock s on s.item_id = i.id order by i.name`,
  customers: `select id, name, nickname, area, phone_enc, credit_limit_paise, balance_paise, anonymised_at, created_at from customers order by name`,
  bills: `select id, doc, status, invoice_no, customer_id, original_bill_id, subtotal_paise, discount_paise, round_off_paise, total_paise, completed_at, voided_at, void_reason from bills order by completed_at`,
  bill_lines: `select l.bill_id, b.invoice_no, l.line_no, l.item_id, l.item_name, l.unit, l.qty_milli, l.unit_price_paise, l.line_discount_paise,
                      l.bill_discount_share_paise, l.net_paise, l.unit_cost_paise from bill_lines l join bills b on b.id = l.bill_id order by b.completed_at, l.line_no`,
  payments: `select id, bill_id, customer_id, mode, amount_paise, direction, status, upi_ref, received_at from payments order by received_at`,
  ledger: `select l.id, l.customer_id, c.name as customer, l.kind, l.amount_paise, l.bill_id, l.note, l.occurred_at from customer_ledger l join customers c on c.id = l.customer_id order by l.occurred_at`,
  supplier_bills: `select id, status, supplier_name, bill_no, bill_date::text as bill_date, total_paise, paid_paise, lines, purchase_id, saved_at from supplier_bills order by bill_date`,
  expenses: `select id, category, amount_paise, mode, note, occurred_at from expenses order by occurred_at`,
  stock_movements: `select m.id, m.item_id, i.name as item, m.delta_milli, m.reason, m.ref_type, m.ref_id, m.unit_cost_paise, m.occurred_at from stock_movements m join items i on i.id = m.item_id order by m.occurred_at`,
};

export default async function reportRoutes(app: FastifyInstance, svc: Services) {
  app.addHook('preHandler', async (req) => {
    await authenticate(svc, req);
  });

  app.get('/reports/summary', async (req) => {
    const q = parse(schemas.ReportQuery, req.query);
    return inShop(svc, req, async (ctx) => {
      const { from, to } = periodRange(q, svc.now());
      const base = await ctx.db.query(
        `select count(*) filter (where doc <> 'credit_note' and status = 'completed')::int as bills,
                coalesce(sum(total_paise) filter (where status = 'completed'), 0) as net_sales,
                coalesce(sum(total_paise) filter (where doc <> 'credit_note' and status = 'completed'), 0) as gross_sales,
                coalesce(-sum(total_paise) filter (where doc = 'credit_note' and status = 'completed'), 0) as returns,
                coalesce(sum(discount_paise) filter (where status = 'completed'), 0) as bill_discounts
           from bills where completed_at >= $1 and completed_at < $2`,
        [from, to],
      );
      const b = base.rows[0];
      if (!ctx.can('report.full')) {
        if (!ctx.can('report.basic')) throw E.forbidden();
        if (q.period !== 'today') throw E.forbidden('You can only see today’s bill count.');
        return { period: q.period, from, to, bills: b.bills };
      }
      const [pay, voids, items, hours, days, exp, udh, lowStock, staff, lineDisc] = await Promise.all([
        ctx.db.query(
          `select p.mode, p.status, sum(p.amount_paise) as amount from payments p join bills b on b.id = p.bill_id
            where b.completed_at >= $1 and b.completed_at < $2 and b.status = 'completed' and p.direction = 'in' group by p.mode, p.status`,
          [from, to],
        ),
        ctx.db.query(`select count(*)::int as n, coalesce(sum(total_paise),0) as amount from bills where voided_at >= $1 and voided_at < $2`, [from, to]),
        ctx.db.query(
          `select l.item_id, max(l.item_name) as name, max(l.unit::text) as unit, sum(l.qty_milli) as qty_milli, sum(l.net_paise) as sales_paise,
                  sum(case when l.unit_cost_paise is null then null else round(l.qty_milli * l.unit_cost_paise / 1000.0) end) as cost_paise,
                  bool_or(l.unit_cost_paise is null) as cost_unknown
             from bill_lines l join bills b on b.id = l.bill_id
            where b.completed_at >= $1 and b.completed_at < $2 and b.status = 'completed' group by l.item_id`,
          [from, to],
        ),
        ctx.db.query(
          `select extract(hour from completed_at at time zone 'Asia/Kolkata')::int as hour, extract(isodow from completed_at at time zone 'Asia/Kolkata')::int as dow,
                  count(*)::int as bills, sum(total_paise) as sales
             from bills where completed_at >= $1 and completed_at < $2 and status = 'completed' and doc <> 'credit_note' group by 1, 2`,
          [from, to],
        ),
        ctx.db.query(
          `select to_char(completed_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as day, count(*) filter (where doc <> 'credit_note')::int as bills, sum(total_paise) as sales
             from bills where completed_at >= $1 and completed_at < $2 and status = 'completed' group by 1 order by 1`,
          [from, to],
        ),
        ctx.db.query(`select category, sum(amount_paise) as amount from expenses where occurred_at >= $1 and occurred_at < $2 group by category`, [from, to]),
        ctx.db.query(
          `select coalesce(sum(balance_paise) filter (where balance_paise > 0), 0) as outstanding,
                  coalesce(json_agg(json_build_object('id', id, 'name', name, 'balance_paise', balance_paise) order by balance_paise desc)
                           filter (where balance_paise > 0), '[]') as debtors
             from (select id, name, balance_paise from customers where deleted_at is null order by balance_paise desc limit 1000) c`,
        ),
        ctx.db.query(`select count(*)::int n from items i left join item_stock s on s.item_id = i.id where i.deleted_at is null and coalesce(s.qty_milli,0) <= i.low_level_milli`),
        ctx.db.query(
          `select b.created_by as user_id, coalesce(m.display_name, m.role::text) as name,
                  count(*) filter (where b.doc <> 'credit_note')::int as bills,
                  count(*) filter (where b.status = 'void')::int as voids,
                  count(*) filter (where b.doc = 'credit_note')::int as returns,
                  coalesce(sum(b.discount_paise),0) as discounts
             from bills b left join shop_members m on m.user_id = b.created_by and m.shop_id = b.shop_id
            where b.completed_at >= $1 and b.completed_at < $2 group by 1, 2`,
          [from, to],
        ),
        ctx.db.query(
          `select coalesce(sum(l.line_discount_paise),0) as d from bill_lines l join bills b on b.id = l.bill_id
            where b.completed_at >= $1 and b.completed_at < $2 and b.status = 'completed'`,
          [from, to],
        ),
      ]);
      const buy = (
        await ctx.db.query(
          `select coalesce(sum(total_paise) filter (where bill_date >= ($1::timestamptz at time zone 'Asia/Kolkata')::date and bill_date < ($2::timestamptz at time zone 'Asia/Kolkata')::date), 0) as bought,
                  coalesce(sum(total_paise - paid_paise), 0) as due
             from supplier_bills where status = 'saved'`,
          [from, to],
        )
      ).rows[0];
      const itemRows = items.rows.map((r) => ({ ...r, qty_milli: Number(r.qty_milli), sales_paise: Number(r.sales_paise) }));
      const known = itemRows.filter((r) => !r.cost_unknown);
      const cogs = known.reduce((s, r) => s + Number(r.cost_paise), 0);
      const knownSales = known.reduce((s, r) => s + r.sales_paise, 0);
      const expenses = exp.rows.reduce((s, r) => s + Number(r.amount), 0);
      const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, bills: 0, sales_paise: 0 }));
      const byDow = Array.from({ length: 7 }, (_, d) => ({ dow: d + 1, bills: 0, sales_paise: 0 }));
      for (const r of hours.rows) {
        byHour[r.hour]!.bills += r.bills; byHour[r.hour]!.sales_paise += Number(r.sales);
        byDow[r.dow - 1]!.bills += r.bills; byDow[r.dow - 1]!.sales_paise += Number(r.sales);
      }
      const dayRows = days.rows.map((r) => ({ day: r.day, bills: r.bills, sales_paise: Number(r.sales) }));
      const best = dayRows.reduce<null | (typeof dayRows)[number]>((a, r) => (!a || r.sales_paise > a.sales_paise ? r : a), null);
      return {
        period: q.period, from, to,
        bills: b.bills,
        gross_sales_paise: b.gross_sales,
        returns_paise: b.returns,
        net_sales_paise: b.net_sales,
        average_bill_paise: b.bills ? Math.round(b.gross_sales / b.bills) : 0,
        discounts_paise: b.bill_discounts + Number(lineDisc.rows[0].d),
        payment_split: pay.rows.map((r) => ({ mode: r.mode, status: r.status, amount_paise: Number(r.amount) })),
        voids: { count: voids.rows[0].n, amount_paise: voids.rows[0].amount },
        ...(ctx.can('cost.view')
          ? {
              // not part of profit: profit already counts the cost of what was sold
              purchases_paise: Number(buy.bought),
              supplier_due_paise: Number(buy.due),
              profit: {
                sales_with_known_cost_paise: knownSales,
                cost_of_goods_paise: cogs,
                expenses_paise: expenses,
                estimated_profit_paise: knownSales - cogs - expenses,
                profit_unknown_items: itemRows.filter((r) => r.cost_unknown).map((r) => ({ item_id: r.item_id, name: r.name, sales_paise: r.sales_paise })),
              },
            }
          : {}),
        top_by_value: [...itemRows].sort((a, z) => z.sales_paise - a.sales_paise).slice(0, 10).map(({ cost_paise, cost_unknown, ...r }) => r),
        top_by_qty: [...itemRows].sort((a, z) => z.qty_milli - a.qty_milli).slice(0, 10).map(({ cost_paise, cost_unknown, ...r }) => r),
        by_hour: byHour,
        by_weekday: byDow,
        by_day: dayRows,
        best_day: best,
        expenses_by_category: exp.rows.map((r) => ({ category: r.category, amount_paise: Number(r.amount) })),
        expenses_paise: expenses,
        udhaar_outstanding_paise: Number(udh.rows[0].outstanding),
        top_debtors: (udh.rows[0].debtors as any[]).slice(0, 10),
        low_stock_items: lowStock.rows[0].n,
        staff: staff.rows.map((r) => ({ ...r, discounts: Number(r.discounts) })),
      };
    });
  });

  // ---------------- Audit ----------------
  app.get('/audit', async (req) => {
    const q = parse(z.strictObject({ limit: z.coerce.number().int().min(1).max(200).default(50), before_id: z.coerce.number().int().positive().optional() }), req.query);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('audit.view');
      const r = await ctx.db.query(
        `select id, actor_id, device_id, action, entity, entity_id, before, after, approved_by, at from audit_log
          where ($1::bigint is null or id < $1) order by id desc limit $2`,
        [q.before_id ?? null, q.limit],
      );
      return { entries: r.rows };
    });
  });

  app.get('/audit/verify', async (req) =>
    inShop(svc, req, async (ctx) => {
      await ctx.require('audit.view');
      const r = await ctx.db.query(
        `select id,
                hash = digest(coalesce(prev_hash, '\\x'::bytea) ||
                  convert_to(concat_ws('|', shop_id, actor_id, device_id, action, entity, entity_id, coalesce(before::text, ''), coalesce(after::text, ''),
                             approved_by, to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')), 'UTF8'), 'sha256') as hash_ok,
                prev_hash is not distinct from lag(hash) over (order by id) as link_ok
           from audit_log order by id`,
      );
      const bad = r.rows.find((x) => !x.hash_ok || !x.link_ok);
      return { ok: !bad, entries: r.rows.length, first_bad_id: bad?.id ?? null };
    }),
  );

  // ---------------- Exports (owner + PIN) ----------------
  app.get('/exports/:entity', async (req, reply) => {
    const { entity } = parse(z.strictObject({ entity: z.enum(Object.keys(EXPORTS) as [string, ...string[]]) }), req.params);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('data.export');
      const rows = (await ctx.db.query(EXPORTS[entity]!)).rows.map((r) => {
        if (entity === 'customers') {
          const { phone_enc, ...rest } = r;
          return { ...rest, phone: phone_enc ? svc.cipher.decrypt(`customer:${ctx.shopId}`, phone_enc) : null };
        }
        return r;
      });
      await ctx.audit('data.export', 'export', null, null, { entity, rows: rows.length });
      reply.header('content-type', 'text/csv; charset=utf-8');
      reply.header('content-disposition', `attachment; filename="voiceshop-${entity}.csv"`);
      return toCsv(rows);
    });
  });

  // ---------------- Account deletion (notice + waiting period) ----------------
  app.post('/privacy/delete-account', async (req, reply) =>
    inShop(svc, req, async (ctx) => {
      await ctx.require('account.delete');
      const ex = await ctx.db.query(`select id, erase_after from data_requests where kind = 'erase_account' and status = 'received'`);
      if (ex.rowCount) return { request_id: ex.rows[0].id, erase_after: ex.rows[0].erase_after };
      const id = uuidv7();
      const r = await ctx.db.query(
        `insert into data_requests (id, shop_id, user_id, kind, erase_after) values ($1,$2,$3,'erase_account', now() + make_interval(days => $4)) returning erase_after`,
        [id, ctx.shopId, ctx.userId, svc.cfg.ACCOUNT_DELETE_WAIT_DAYS],
      );
      await ctx.audit('account.delete_requested', 'shop', ctx.shopId, null, { erase_after: r.rows[0].erase_after });
      reply.code(202);
      return { request_id: id, erase_after: r.rows[0].erase_after };
    }),
  );

  app.delete('/privacy/delete-account', async (req) =>
    inShop(svc, req, async (ctx) => {
      if (ctx.role !== 'owner') throw E.forbidden();
      const r = await ctx.db.query(`update data_requests set status = 'cancelled', done_at = now() where kind = 'erase_account' and status = 'received' returning id`);
      if (!r.rowCount) throw new AppError(404, 'NOT_FOUND', 'No deletion request is pending.');
      await ctx.audit('account.delete_cancelled', 'shop', ctx.shopId);
      return { ok: true };
    }),
  );
}
