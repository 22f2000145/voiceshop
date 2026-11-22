import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, IdParam, inShop, parse, type ShopCtx, type Services } from '../context';
import { E } from '../lib/errors';
import { dailySummaryText, paymentText, receiptText, reminderText, waLink } from '../lib/whatsapp';
import { maskPhone } from './shops';
import { periodRange } from './reports';

/**
 * Click-to-send WhatsApp links. Read-only: nothing is sent by the server. The link carries the customer's number,
 * so each kind is gated by the permission for the action it follows (billing, taking a payment) or by customer.edit.
 */

const PaymentParam = z.strictObject({ id: z.uuid(), paymentId: z.uuid() });
const SummaryQuery = z.strictObject({ period: z.enum(['today', 'yesterday']).default('today') });

function out(phone: string | null, text: string) {
  return { url: waLink(phone, text), text, has_phone: !!phone, to_masked: phone ? maskPhone(phone.slice(-4)) : null };
}

async function shopInfo(ctx: ShopCtx) {
  return (await ctx.db.query('select name, bill_footer, upi_vpa, phone_display from shops where id = $1', [ctx.shopId])).rows[0];
}

function customerPhone(svc: Services, c: any): string | null {
  return c?.phone_enc && !c.anonymised_at ? svc.cipher.decrypt(`customer:${c.shop_id}`, c.phone_enc) : null;
}

export default async function whatsappRoutes(app: FastifyInstance, svc: Services) {
  app.addHook('preHandler', async (req) => {
    await authenticate(svc, req);
  });

  /** Bill receipt, to the bill's customer if they have a number (else WhatsApp asks whom to send it to). */
  app.get('/whatsapp/bills/:id', async (req) => {
    const { id } = parse(IdParam, req.params);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('bill.create');
      const b = (await ctx.db.query('select * from bills where id = $1', [id])).rows[0];
      if (!b) throw E.notFound('Bill');
      const lines = (await ctx.db.query('select item_name, qty_milli, unit, line_total_paise from bill_lines where bill_id = $1 order by line_no', [id])).rows;
      const pays = (await ctx.db.query('select mode, amount_paise, direction, status from payments where bill_id = $1 order by received_at, id', [id])).rows;
      const c = b.customer_id ? (await ctx.db.query('select * from customers where id = $1', [b.customer_id])).rows[0] : null;
      const shop = await shopInfo(ctx);
      const named = c && !c.anonymised_at;
      const text = receiptText({
        shopName: shop.name, footer: shop.bill_footer, customerName: named ? c.name : null, invoiceNo: b.invoice_no, doc: b.doc, status: b.status,
        completedAt: b.completed_at, lines, discountPaise: Number(b.discount_paise), roundOffPaise: Number(b.round_off_paise),
        totalPaise: Number(b.total_paise), payments: pays.map((p) => ({ ...p, amount_paise: Number(p.amount_paise) })),
        balancePaise: named ? Number(c.balance_paise) : null,
      });
      return out(customerPhone(svc, c), text);
    });
  });

  /** Udhaar reminder with the shop's UPI ID. Owner/manager by default: it reaches out unprompted. */
  app.get('/whatsapp/customers/:id/reminder', async (req) => {
    const { id } = parse(IdParam, req.params);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('customer.edit');
      const c = (await ctx.db.query('select * from customers where id = $1 and deleted_at is null', [id])).rows[0];
      if (!c) throw E.notFound('Customer');
      if (c.anonymised_at) throw E.conflict('ANONYMISED', 'This customer was deleted.');
      if (Number(c.balance_paise) <= 0) throw E.conflict('NOTHING_DUE', 'This customer owes nothing.');
      const shop = await shopInfo(ctx);
      return out(customerPhone(svc, c), reminderText({
        shopName: shop.name, customerName: c.name, balancePaise: Number(c.balance_paise), upiVpa: shop.upi_vpa, shopPhone: shop.phone_display,
      }));
    });
  });

  /** "Your payment was received", right after a khata payment. Shows the balance as it is now. */
  app.get('/whatsapp/customers/:id/payments/:paymentId', async (req) => {
    const { id, paymentId } = parse(PaymentParam, req.params);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('khata.payment');
      const c = (await ctx.db.query('select * from customers where id = $1 and deleted_at is null', [id])).rows[0];
      if (!c) throw E.notFound('Customer');
      if (c.anonymised_at) throw E.conflict('ANONYMISED', 'This customer was deleted.');
      const p = (await ctx.db.query(`select * from payments where id = $1 and customer_id = $2 and bill_id is null and status = 'confirmed'`, [paymentId, id])).rows[0];
      if (!p) throw E.notFound('Payment');
      const shop = await shopInfo(ctx);
      return out(customerPhone(svc, c), paymentText({
        shopName: shop.name, customerName: c.name, amountPaise: Number(p.amount_paise), mode: p.mode, at: p.received_at, balancePaise: Number(c.balance_paise),
      }));
    });
  });

  /** End-of-day summary, to the signed-in user's own WhatsApp number. */
  app.get('/whatsapp/daily-summary', async (req) => {
    const q = parse(SummaryQuery, req.query);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('report.full');
      const { from, to } = periodRange({ period: q.period }, svc.now());
      const r = (sql: string, args: unknown[] = [from, to]) => ctx.db.query(sql, args).then((x) => x.rows);
      const [[b], modes, [udh], [exp], [outst], [voids], [low], top, [me]] = await Promise.all([
        r(`select count(*) filter (where doc <> 'credit_note')::int as bills, coalesce(sum(total_paise), 0)::bigint as net,
                  coalesce(-sum(total_paise) filter (where doc = 'credit_note'), 0)::bigint as returns
             from bills where completed_at >= $1 and completed_at < $2 and status = 'completed'`),
        r(`select p.mode, sum(p.amount_paise)::bigint as amount from payments p join bills b on b.id = p.bill_id
            where b.completed_at >= $1 and b.completed_at < $2 and b.status = 'completed' and p.direction = 'in' and p.status <> 'failed' group by p.mode`),
        r(`select coalesce(sum(amount_paise) filter (where kind = 'debit' and bill_id is not null), 0)::bigint as given,
                  coalesce(sum(amount_paise) filter (where kind = 'credit' and payment_id is not null), 0)::bigint as collected
             from customer_ledger where occurred_at >= $1 and occurred_at < $2`),
        r(`select coalesce(sum(amount_paise), 0)::bigint as amount from expenses where occurred_at >= $1 and occurred_at < $2`),
        r(`select coalesce(sum(balance_paise) filter (where balance_paise > 0), 0)::bigint as amount from customers where deleted_at is null`, []),
        r(`select count(*)::int as n from bills where voided_at >= $1 and voided_at < $2`),
        r(`select count(*)::int as n from items i left join item_stock s on s.item_id = i.id
            where i.deleted_at is null and i.low_level_milli > 0 and coalesce(s.qty_milli, 0) <= i.low_level_milli`, []),
        r(`select max(l.item_name) as name, sum(l.net_paise)::bigint as sales_paise from bill_lines l join bills b on b.id = l.bill_id
            where b.completed_at >= $1 and b.completed_at < $2 and b.status = 'completed' and b.doc <> 'credit_note'
            group by l.item_id order by 2 desc limit 3`),
        r('select id, phone_enc from users where id = $1', [ctx.userId]),
      ]);
      const shop = await shopInfo(ctx);
      const text = dailySummaryText({
        shopName: shop.name, day: from, bills: b.bills, netSalesPaise: Number(b.net), returnsPaise: Number(b.returns),
        byMode: Object.fromEntries(modes.map((m: any) => [m.mode, Number(m.amount)])),
        udhaarGivenPaise: Number(udh.given), udhaarCollectedPaise: Number(udh.collected), expensesPaise: Number(exp.amount),
        outstandingPaise: Number(outst.amount), voids: voids.n, lowStock: low.n,
        topItems: top.map((t: any) => ({ name: t.name, sales_paise: Number(t.sales_paise) })),
      });
      return out(svc.cipher.decrypt(`user:${me.id}`, me.phone_enc), text);
    });
  });
}
