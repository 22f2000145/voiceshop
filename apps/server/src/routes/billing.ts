import type { FastifyInstance } from 'fastify';
import { BillError, changeDue, computeBill, financialYear, invoiceNumber, refundForReturn, schemas, weightedAvgCost } from '@voiceshop/core';
import { authenticate, IdParam, idempotent, inShop, parse, type ShopCtx, type Services } from '../context';
import type { Db } from '../db/pool';
import { uuidv7 } from '../lib/crypto';
import { AppError, E } from '../lib/errors';
import { ensureSeries } from './shops';

async function nextInvoice(db: Db, ctx: ShopCtx, at: Date, creditNote: boolean) {
  const series = await ensureSeries(db, ctx.shopId, ctx.deviceId);
  const fy = financialYear(at);
  const doc = creditNote ? 'credit_note' : 'cash_memo';
  const r = await db.query(
    `insert into number_series (shop_id, device_id, series_code, fy, doc, next_number) values ($1,$2,$3,$4,$5,2)
     on conflict (shop_id, device_id, fy, doc) do update set next_number = number_series.next_number + 1
     returning next_number - 1 as n`,
    [ctx.shopId, ctx.deviceId, series, fy, doc],
  );
  return { fy, invoice_no: invoiceNumber(series, fy, r.rows[0].n, creditNote) };
}

function billOut(b: any, lines: any[], payments: any[], showCost: boolean) {
  return {
    id: b.id, doc: b.doc, status: b.status, invoice_no: b.invoice_no, fy: b.fy, customer_id: b.customer_id,
    original_bill_id: b.original_bill_id, subtotal_paise: b.subtotal_paise, discount_paise: b.discount_paise,
    round_off_paise: b.round_off_paise, total_paise: b.total_paise, completed_at: b.completed_at, created_by: b.created_by,
    voided_at: b.voided_at, void_reason: b.void_reason,
    lines: lines.map((l) => ({
      id: l.id, line_no: l.line_no, item_id: l.item_id, item_name: l.item_name, unit: l.unit, qty_milli: l.qty_milli,
      unit_price_paise: l.unit_price_paise, line_discount_paise: l.line_discount_paise, bill_discount_share_paise: l.bill_discount_share_paise,
      line_total_paise: l.line_total_paise, net_paise: l.net_paise, orig_line_id: l.orig_line_id,
      ...(showCost ? { unit_cost_paise: l.unit_cost_paise } : {}),
    })),
    payments: payments.map((p) => ({ id: p.id, mode: p.mode, amount_paise: p.amount_paise, direction: p.direction, status: p.status, upi_ref: p.upi_ref })),
  };
}

async function loadBill(ctx: ShopCtx, id: string, lock = false) {
  const b = (await ctx.db.query(`select * from bills where id = $1 ${lock ? 'for update' : ''}`, [id])).rows[0];
  if (!b) throw E.notFound('Bill');
  const lines = (await ctx.db.query('select * from bill_lines where bill_id = $1 order by line_no', [id])).rows;
  const pays = (await ctx.db.query('select * from payments where bill_id = $1 order by received_at, id', [id])).rows;
  return { b, lines, pays };
}

function wrapBillError(e: unknown): never {
  if (e instanceof BillError) throw E.bad(e.code, e.message);
  throw e;
}

export default async function billingRoutes(app: FastifyInstance, svc: Services) {
  app.addHook('preHandler', async (req) => {
    await authenticate(svc, req);
  });

  // ---------------- Complete a bill ----------------
  app.post('/bills', async (req, reply) => {
    const body = parse(schemas.BillCreate, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('bill.create');
      const result = await idempotent(ctx, body.client_id, 'bill.create', body, async () => {
        const settings = schemas.ShopSettings.parse(ctx.settings);
        const ids = [...new Set(body.lines.map((l) => l.item_id))];
        const items = new Map(
          (await ctx.db.query('select * from items where id = any($1::uuid[]) and deleted_at is null', [ids])).rows.map((r) => [r.id, r]),
        );
        let customPrice = false;
        const computeIn = body.lines.map((l) => {
          const it = items.get(l.item_id);
          if (!it) throw E.bad('UNKNOWN_ITEM', 'An item on the bill was not found.', { item_id: l.item_id });
          if (it.unit === 'pcs' && !it.allow_loose_pcs && l.qty_milli % 1000 !== 0)
            throw E.bad('WHOLE_PIECES', `${it.name} is sold in whole pieces.`, { item_id: l.item_id });
          const price = l.unit_price_paise ?? it.price_paise;
          if (price !== it.price_paise) customPrice = true;
          return { qty_milli: l.qty_milli, unit_price_paise: price, line_discount_paise: l.line_discount_paise ?? 0 };
        });
        if (customPrice) await ctx.require('bill.custom_price');
        let comp;
        try {
          comp = computeBill(computeIn, body.discount_paise ?? 0, { roundOff: settings.round_off });
        } catch (e) {
          wrapBillError(e);
        }
        const totalDiscount = comp.discount_paise + comp.lines.reduce((s, l) => s + l.line_discount_paise, 0);
        const gross = comp.lines.reduce((s, l) => s + l.gross_paise, 0);
        const limit = Math.max(Math.floor((gross * settings.discount_limit_bp) / 10000), settings.discount_limit_paise);
        if (totalDiscount > limit) await ctx.require('bill.discount_over_limit');

        // Payments must add up exactly to the total.
        const paid = body.payments.reduce((s, p) => s + p.amount_paise, 0);
        if (comp.total_paise <= 0) throw E.bad('BILL_ZERO', 'The bill total must be more than zero.');
        if (paid !== comp.total_paise)
          throw E.bad('PAYMENT_MISMATCH', 'Payments do not add up to the bill total.', { total_paise: comp.total_paise, paid_paise: paid });
        const credit = body.payments.filter((p) => p.mode === 'credit').reduce((s, p) => s + p.amount_paise, 0);
        let change = 0;
        for (const p of body.payments) {
          if (p.tendered_paise !== undefined) {
            if (p.mode !== 'cash') throw E.bad('BAD_TENDER', 'Cash given only applies to cash payments.');
            if (p.tendered_paise < p.amount_paise) throw E.bad('BAD_TENDER', 'Cash given is less than the cash amount.');
            change += changeDue(p.amount_paise, p.tendered_paise);
          }
        }
        let customer: any = null;
        if (body.customer_id) {
          customer = (await ctx.db.query('select * from customers where id = $1 and deleted_at is null for update', [body.customer_id])).rows[0];
          if (!customer) throw E.bad('UNKNOWN_CUSTOMER', 'Customer not found.');
          if (customer.anonymised_at) throw E.bad('UNKNOWN_CUSTOMER', 'Customer not found.');
        }
        if (credit > 0) {
          await ctx.require('bill.credit');
          if (!customer) throw E.bad('CUSTOMER_REQUIRED', 'Choose the customer for udhaar.');
          const newBal = customer.balance_paise + credit;
          if (customer.credit_limit_paise != null && newBal > customer.credit_limit_paise) {
            if (!body.override_credit_limit)
              throw new AppError(409, 'CREDIT_LIMIT', `${customer.name}'s limit is ₹${Math.floor(customer.credit_limit_paise / 100)}.`, {
                balance_paise: customer.balance_paise, limit_paise: customer.credit_limit_paise, new_balance_paise: newBal,
              });
            // Override always needs the owner's PIN, whoever is billing.
            await ctx.approve();
          }
        }

        const now = svc.now();
        const { fy, invoice_no } = await nextInvoice(ctx.db, ctx, now, false);
        const billId = uuidv7();
        await ctx.db.query(
          `insert into bills (id, shop_id, doc, status, fy, invoice_no, customer_id, subtotal_paise, discount_paise, round_off_paise, total_paise,
                              created_by, device_id, completed_at)
           values ($1,$2,'cash_memo','completed',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [billId, ctx.shopId, fy, invoice_no, customer?.id ?? null, comp.subtotal_paise, comp.discount_paise, comp.round_off_paise, comp.total_paise,
            ctx.userId, ctx.deviceId, now],
        );
        for (let i = 0; i < comp.lines.length; i++) {
          const l = comp.lines[i]!;
          const it = items.get(body.lines[i]!.item_id)!;
          await ctx.db.query(
            `insert into bill_lines (id, shop_id, bill_id, line_no, item_id, item_name, unit, qty_milli, unit_price_paise, line_discount_paise,
                                     bill_discount_share_paise, line_total_paise, net_paise, unit_cost_paise)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
            [uuidv7(), ctx.shopId, billId, i + 1, it.id, it.name, it.unit, l.qty_milli, l.unit_price_paise, l.line_discount_paise,
              l.bill_discount_share_paise, l.line_total_paise, l.net_paise, it.avg_cost_paise],
          );
          await ctx.db.query(
            `insert into stock_movements (id, shop_id, item_id, delta_milli, reason, ref_type, ref_id, unit_cost_paise, user_id, device_id, occurred_at)
             values ($1,$2,$3,$4,'sale','bill',$5,$6,$7,$8,$9)`,
            [uuidv7(), ctx.shopId, it.id, -l.qty_milli, billId, it.avg_cost_paise, ctx.userId, ctx.deviceId, now],
          );
        }
        // Negative stock is allowed (shelf may hold more than the app knows) but flags the item for a count.
        await ctx.db.query(
          `update items set needs_count = true where id in (select item_id from item_stock where item_id = any($1::uuid[]) and qty_milli < 0) and not needs_count`,
          [ids],
        );
        for (const p of body.payments) {
          const pid = uuidv7();
          const status = p.mode === 'upi' ? 'pending' : 'confirmed';
          await ctx.db.query(
            `insert into payments (id, shop_id, bill_id, customer_id, mode, amount_paise, status, upi_ref, received_at, confirmed_by, confirmed_at, user_id, device_id)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [pid, ctx.shopId, billId, customer?.id ?? null, p.mode, p.amount_paise, status, p.upi_ref ?? null, now,
              status === 'confirmed' ? ctx.userId : null, status === 'confirmed' ? now : null, ctx.userId, ctx.deviceId],
          );
          if (p.mode === 'credit')
            await ctx.db.query(
              `insert into customer_ledger (id, shop_id, customer_id, kind, amount_paise, bill_id, payment_id, user_id, device_id, occurred_at)
               values ($1,$2,$3,'debit',$4,$5,$6,$7,$8,$9)`,
              [uuidv7(), ctx.shopId, customer.id, p.amount_paise, billId, pid, ctx.userId, ctx.deviceId, now],
            );
        }
        await ctx.audit('bill.create', 'bill', billId, null, {
          invoice_no, total_paise: comp.total_paise, discount_paise: totalDiscount, custom_price: customPrice, credit_paise: credit,
          credit_override: !!body.override_credit_limit && credit > 0,
        });
        const full = await loadBill(ctx, billId);
        const balance = customer ? (await ctx.db.query('select balance_paise from customers where id = $1', [customer.id])).rows[0].balance_paise : null;
        return {
          bill: billOut(full.b, full.lines, full.pays, ctx.can('cost.view')),
          change_due_paise: change,
          ...(customer ? { customer_balance_paise: balance, customer_old_balance_paise: customer.balance_paise } : {}),
        };
      });
      reply.code(201);
      return result;
    });
  });

  app.get('/bills', async (req) => {
    const q = parse(schemas.ListQuery, req.query);
    return inShop(svc, req, async (ctx) => {
      const args: unknown[] = [];
      let where = 'true';
      if (q.before) {
        args.push(q.before);
        where += ` and b.completed_at < $${args.length}`;
      }
      if (q.q) {
        args.push(`%${q.q.replace(/[\\%_]/g, (m) => '\\' + m)}%`);
        where += ` and (b.invoice_no ilike $${args.length} or c.name ilike $${args.length})`;
      }
      args.push(q.limit);
      const r = await ctx.db.query(
        `select b.id, b.doc, b.status, b.invoice_no, b.total_paise, b.completed_at, b.customer_id, c.name as customer_name, b.created_by,
                (select string_agg(distinct p.mode::text, ',') from payments p where p.bill_id = b.id) as modes
           from bills b left join customers c on c.id = b.customer_id where ${where}
          order by b.completed_at desc limit $${args.length}`,
        args,
      );
      return { bills: r.rows };
    });
  });

  app.get('/bills/:id', async (req) => {
    const { id } = parse(IdParam, req.params);
    return inShop(svc, req, async (ctx) => {
      const full = await loadBill(ctx, id);
      const returned = (
        await ctx.db.query(
          `select l.orig_line_id, -sum(l.qty_milli) as qty from bill_lines l join bills b on b.id = l.bill_id
            where b.original_bill_id = $1 and b.status = 'completed' group by l.orig_line_id`,
          [id],
        )
      ).rows;
      return { bill: billOut(full.b, full.lines, full.pays, ctx.can('cost.view')), returned };
    });
  });

  // ---------------- Void ----------------
  app.post('/bills/:id/void', async (req) => {
    const { id } = parse(IdParam, req.params);
    const body = parse(schemas.BillVoid, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('bill.void');
      const { b, lines, pays } = await loadBill(ctx, id, true);
      if (b.status === 'void') throw E.conflict('ALREADY_VOID', 'This bill is already void.');
      if (b.doc === 'credit_note') throw E.conflict('NOT_ALLOWED', 'Credit notes cannot be voided.');
      const ret = await ctx.db.query(`select 1 from bills where original_bill_id = $1 and status = 'completed' limit 1`, [id]);
      if (ret.rowCount) throw E.conflict('HAS_RETURNS', 'This bill has returns; return the rest instead of voiding.');
      for (const l of lines)
        await ctx.db.query(
          `insert into stock_movements (id, shop_id, item_id, delta_milli, reason, ref_type, ref_id, unit_cost_paise, user_id, device_id)
           values ($1,$2,$3,$4,'void_reversal','bill',$5,$6,$7,$8)`,
          [uuidv7(), ctx.shopId, l.item_id, l.qty_milli, id, l.unit_cost_paise, ctx.userId, ctx.deviceId],
        );
      for (const p of pays) {
        if (p.mode === 'credit')
          await ctx.db.query(
            `insert into customer_ledger (id, shop_id, customer_id, kind, amount_paise, bill_id, payment_id, note, user_id, device_id)
             values ($1,$2,$3,'credit',$4,$5,$6,'bill void',$7,$8)`,
            [uuidv7(), ctx.shopId, p.customer_id, p.amount_paise, id, p.id, ctx.userId, ctx.deviceId],
          );
        if (p.status === 'confirmed' || p.status === 'pending') await ctx.db.query(`update payments set status = 'refunded' where id = $1`, [p.id]);
      }
      await ctx.db.query(`update bills set status = 'void', voided_at = now(), voided_by = $2, void_reason = $3 where id = $1`, [id, ctx.userId, body.reason]);
      await ctx.audit('bill.void', 'bill', id, { status: 'completed', total_paise: b.total_paise }, { status: 'void', reason: body.reason });
      const full = await loadBill(ctx, id);
      return { bill: billOut(full.b, full.lines, full.pays, ctx.can('cost.view')) };
    });
  });

  // ---------------- Returns (credit note) ----------------
  app.post('/bills/:id/returns', async (req, reply) => {
    const { id } = parse(IdParam, req.params);
    const body = parse(schemas.BillReturn, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('bill.return');
      const out = await idempotent(ctx, body.client_id, 'bill.return', { id, ...body }, async () => {
        const { b, lines } = await loadBill(ctx, id, true);
        if (b.status !== 'completed' || b.doc === 'credit_note') throw E.conflict('NOT_RETURNABLE', 'This bill cannot be returned.');
        const already = new Map<string, number>(
          (
            await ctx.db.query(
              `select l.orig_line_id, -sum(l.qty_milli) as qty from bill_lines l join bills cb on cb.id = l.bill_id
                where cb.original_bill_id = $1 and cb.status = 'completed' group by l.orig_line_id`,
              [id],
            )
          ).rows.map((r) => [r.orig_line_id, Number(r.qty)]),
        );
        const byId = new Map(lines.map((l) => [l.id, l]));
        const want = new Map<string, number>();
        for (const r of body.lines) want.set(r.bill_line_id, (want.get(r.bill_line_id) ?? 0) + r.qty_milli);
        let refund = 0;
        const crLines: Array<{ orig: any; qty: number; amount: number }> = [];
        for (const [lineId, qty] of want) {
          const orig = byId.get(lineId);
          if (!orig) throw E.bad('UNKNOWN_LINE', 'That line is not on this bill.');
          const left = orig.qty_milli - (already.get(lineId) ?? 0);
          if (qty > left) throw E.bad('RETURN_TOO_MUCH', `Only ${left / 1000} of ${orig.item_name} can be returned.`, { line_id: lineId, left_milli: left });
          if (orig.unit === 'pcs' && qty % 1000 !== 0 && orig.qty_milli % 1000 === 0) throw E.bad('WHOLE_PIECES', 'Return whole pieces.');
          // refund what was paid for these units, proportionally; last unit gets the remainder so totals match exactly
          const paidLeft = orig.net_paise - Math.floor((orig.net_paise * (already.get(lineId) ?? 0)) / orig.qty_milli);
          const amount = qty === left ? paidLeft : refundForReturn(orig, qty);
          refund += amount;
          crLines.push({ orig, qty, amount });
        }
        if (body.refund_mode === 'credit' && !b.customer_id) throw E.bad('CUSTOMER_REQUIRED', 'This bill has no customer to credit.');
        const now = svc.now();
        const { fy, invoice_no } = await nextInvoice(ctx.db, ctx, now, true);
        const cn = uuidv7();
        await ctx.db.query(
          `insert into bills (id, shop_id, doc, status, fy, invoice_no, customer_id, original_bill_id, subtotal_paise, discount_paise, round_off_paise,
                              total_paise, note, created_by, device_id, completed_at)
           values ($1,$2,'credit_note','completed',$3,$4,$5,$6,$7,0,0,$7,$8,$9,$10,$11)`,
          [cn, ctx.shopId, fy, invoice_no, b.customer_id, id, -refund, body.reason ?? null, ctx.userId, ctx.deviceId, now],
        );
        let n = 1;
        for (const l of crLines) {
          await ctx.db.query(
            `insert into bill_lines (id, shop_id, bill_id, line_no, item_id, item_name, unit, qty_milli, unit_price_paise, line_total_paise, net_paise,
                                     unit_cost_paise, orig_line_id)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11,$12)`,
            [uuidv7(), ctx.shopId, cn, n++, l.orig.item_id, l.orig.item_name, l.orig.unit, -l.qty, l.orig.unit_price_paise, -l.amount, l.orig.unit_cost_paise, l.orig.id],
          );
          await ctx.db.query(
            `insert into stock_movements (id, shop_id, item_id, delta_milli, reason, ref_type, ref_id, unit_cost_paise, user_id, device_id, occurred_at)
             values ($1,$2,$3,$4,'sale_return','bill',$5,$6,$7,$8,$9)`,
            [uuidv7(), ctx.shopId, l.orig.item_id, l.qty, cn, l.orig.unit_cost_paise, ctx.userId, ctx.deviceId, now],
          );
        }
        if (refund > 0) {
          const pid = uuidv7();
          await ctx.db.query(
            `insert into payments (id, shop_id, bill_id, customer_id, mode, amount_paise, direction, status, received_at, confirmed_by, confirmed_at, user_id, device_id)
             values ($1,$2,$3,$4,$5,$6,'out','confirmed',$7,$8,$7,$8,$9)`,
            [pid, ctx.shopId, cn, b.customer_id, body.refund_mode, refund, now, ctx.userId, ctx.deviceId],
          );
          if (body.refund_mode === 'credit')
            await ctx.db.query(
              `insert into customer_ledger (id, shop_id, customer_id, kind, amount_paise, bill_id, payment_id, note, user_id, device_id, occurred_at)
               values ($1,$2,$3,'credit',$4,$5,$6,'return',$7,$8,$9)`,
              [uuidv7(), ctx.shopId, b.customer_id, refund, cn, pid, ctx.userId, ctx.deviceId, now],
            );
        }
        await ctx.audit('bill.return', 'bill', cn, null, { original: id, invoice_no, refund_paise: refund, mode: body.refund_mode });
        const full = await loadBill(ctx, cn);
        return { credit_note: billOut(full.b, full.lines, full.pays, ctx.can('cost.view')), refund_paise: refund };
      });
      reply.code(201);
      return out;
    });
  });

  // ---------------- UPI confirmation ----------------
  app.get('/payments/pending', async (req) =>
    inShop(svc, req, async (ctx) => {
      const r = await ctx.db.query(
        `select p.id, p.bill_id, p.amount_paise, p.received_at, b.invoice_no from payments p join bills b on b.id = p.bill_id
          where p.status = 'pending' order by p.received_at desc limit 100`,
      );
      return { payments: r.rows };
    }),
  );

  app.post('/payments/:id/confirm', async (req) => {
    const { id } = parse(IdParam, req.params);
    const body = parse(schemas.PaymentConfirm, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('bill.create');
      const p = (await ctx.db.query('select * from payments where id = $1 for update', [id])).rows[0];
      if (!p) throw E.notFound('Payment');
      if (p.status !== 'pending') throw E.conflict('NOT_PENDING', 'This payment is not waiting for confirmation.');
      await ctx.db.query(`update payments set status = $2, upi_ref = coalesce($3, upi_ref), confirmed_by = $4, confirmed_at = now() where id = $1`, [
        id, body.status, body.upi_ref ?? null, ctx.userId,
      ]);
      await ctx.audit('payment.' + body.status, 'payment', id, { status: 'pending' }, { status: body.status });
      return { ok: true, status: body.status };
    });
  });

  // ---------------- Stock ----------------
  app.post('/stock/in', async (req, reply) => {
    const body = parse(schemas.StockIn, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('stock.in');
      const out = await idempotent(ctx, body.client_id, 'stock.in', body, async () => {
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

  // ---------------- Expenses ----------------
  app.post('/expenses', async (req, reply) => {
    const body = parse(schemas.ExpenseCreate, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('expense.create');
      const out = await idempotent(ctx, body.client_id, 'expense.create', body, async () => {
        const id = uuidv7();
        await ctx.db.query(
          `insert into expenses (id, shop_id, category, amount_paise, mode, note, user_id, device_id) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [id, ctx.shopId, body.category, body.amount_paise, body.mode, body.note ?? null, ctx.userId, ctx.deviceId],
        );
        await ctx.audit('expense.create', 'expense', id, null, { category: body.category, amount_paise: body.amount_paise });
        return { id };
      });
      reply.code(201);
      return out;
    });
  });

  app.get('/expenses', async (req) => {
    const q = parse(schemas.ListQuery, req.query);
    return inShop(svc, req, async (ctx) => {
      const all = ctx.can('expense.view_all');
      const r = await ctx.db.query(
        `select id, category, amount_paise, mode, note, occurred_at, user_id from expenses
          where ($1::boolean or user_id = $2) order by occurred_at desc limit $3`,
        [all, ctx.userId, q.limit],
      );
      return { expenses: r.rows };
    });
  });
}

