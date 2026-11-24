import type { FastifyInstance } from 'fastify';
import { schemas } from '@voiceshop/core';
import { authenticate, idempotent, IdParam, inShop, parse, type Services, type ShopCtx } from '../context';
import { sha256, uuidv7 } from '../lib/crypto';
import { E } from '../lib/errors';
import { receiveStock } from './stock';

/**
 * Wholesaler bills: the photo is stored first (draft), then read by the AI or typed, checked, and saved.
 * Saving can add the stock in the same transaction. Saved bills are permanent records.
 */

const BILL = `b.id, b.status, b.supplier_name, b.bill_no, to_char(b.bill_date, 'YYYY-MM-DD') as bill_date, b.total_paise, b.paid_paise,
  b.purchase_id is not null as stock_added, b.created_at, b.saved_at`;

async function need(ctx: ShopCtx) {
  await ctx.require('stock.in');
  await ctx.require('cost.view'); // purchase prices: owner and manager
}

async function lock(ctx: ShopCtx, id: string) {
  const r = await ctx.db.query('select * from supplier_bills where id = $1 for update', [id]);
  if (!r.rows[0]) throw E.notFound('Bill');
  return r.rows[0];
}

export default async function supplierBillRoutes(app: FastifyInstance, svc: Services) {
  // onRequest: a photo body is only read for a signed-in user
  app.addHook('onRequest', async (req) => {
    await authenticate(svc, req);
  });

  app.post('/supplier-bills', { bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const { image } = parse(schemas.PhotoUpload, req.body);
    const jpeg = Buffer.from(image, 'base64');
    if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) throw E.bad('BAD_IMAGE', 'Send a JPEG photo.');
    return inShop(svc, req, async (ctx) => {
      await need(ctx);
      const wait = await svc.limiter.hit(`bill-photo:${ctx.shopId}`, 100, 86400);
      if (wait) throw E.rate(wait);
      const id = uuidv7();
      const hash = sha256(jpeg);
      const ins = await ctx.db.query(
        `insert into supplier_bills (id, shop_id, image_sha256, created_by) values ($1,$2,$3,$4) on conflict (shop_id, image_sha256) do nothing`,
        [id, ctx.shopId, hash, ctx.userId],
      );
      if (!ins.rowCount) {
        // the same photo again (a retry or a second upload): point at the first one
        const old = (await ctx.db.query('select id, status from supplier_bills where image_sha256 = $1', [hash])).rows[0];
        return { id: old.id, status: old.status, already: true };
      }
      await ctx.db.query('insert into supplier_bill_images (bill_id, shop_id, jpeg) values ($1,$2,$3)', [id, ctx.shopId, jpeg]);
      await ctx.audit('supplier_bill.upload', 'supplier_bill', id);
      reply.code(201);
      return { id, status: 'draft', already: false };
    });
  });

  app.get('/supplier-bills', async (req) => {
    const q = parse(schemas.SupplierBillList, req.query);
    return inShop(svc, req, async (ctx) => {
      await need(ctx);
      const like = q.q ? `%${q.q.replace(/[\\%_]/g, (m) => '\\' + m)}%` : null;
      const r = await ctx.db.query(
        `select ${BILL}, jsonb_array_length(b.lines) as line_count from supplier_bills b
          where $1::text is null or b.supplier_name ilike $1 or b.bill_no ilike $1
             or exists (select 1 from jsonb_array_elements(b.lines) l where l->>'text' ilike $1)
          order by (b.status = 'draft') desc, b.bill_date desc nulls first, b.id desc limit $2`,
        [like, q.limit],
      );
      const due = await ctx.db.query(
        `select min(supplier_name) as supplier_name, sum(total_paise - paid_paise) as due_paise from supplier_bills
          where status = 'saved' and paid_paise < total_paise group by lower(supplier_name) order by 2 desc limit 50`,
      );
      return { bills: r.rows, due: due.rows.map((x) => ({ ...x, due_paise: Number(x.due_paise) })) };
    });
  });

  app.get('/supplier-bills/:id', async (req) => {
    const { id } = parse(IdParam, req.params);
    return inShop(svc, req, async (ctx) => {
      await need(ctx);
      const r = await ctx.db.query(`select ${BILL}, b.lines, b.read from supplier_bills b where b.id = $1`, [id]);
      if (!r.rows[0]) throw E.notFound('Bill');
      return { bill: r.rows[0] };
    });
  });

  app.get('/supplier-bills/:id/image', async (req) => {
    const { id } = parse(IdParam, req.params);
    return inShop(svc, req, async (ctx) => {
      await need(ctx);
      const r = await ctx.db.query('select jpeg from supplier_bill_images where bill_id = $1', [id]);
      if (!r.rows[0]) throw E.notFound('Photo');
      return { image: r.rows[0].jpeg.toString('base64') };
    });
  });

  app.post('/supplier-bills/:id/save', async (req) => {
    const { id } = parse(IdParam, req.params);
    const body = parse(schemas.SupplierBillSave, req.body);
    if (body.paid_paise > body.total_paise) throw E.bad('PAID_TOO_MUCH', 'Paid amount is more than the bill.');
    if (body.bill_date > new Date(svc.now().getTime() + 330 * 60_000).toISOString().slice(0, 10)) throw E.bad('FUTURE_DATE', 'The bill date is in the future.');
    return inShop(svc, req, async (ctx) => {
      await need(ctx);
      return idempotent(ctx, body.client_id, 'supplier_bill.save', { id, ...body }, async () => {
        const b = await lock(ctx, id);
        if (b.status === 'saved') throw E.conflict('ALREADY_SAVED', 'This bill is already saved.');
        if (body.bill_no && !body.allow_duplicate) {
          // two people saving the same paper bill at once must not both pass
          await ctx.db.query('select pg_advisory_xact_lock(hashtextextended($1, 13))', [ctx.shopId]);
          const dup = await ctx.db.query(
            `select id from supplier_bills where status = 'saved' and lower(supplier_name) = lower($1) and lower(bill_no) = lower($2) limit 1`,
            [body.supplier_name, body.bill_no],
          );
          if (dup.rows[0]) throw E.conflict('DUPLICATE_BILL', 'This supplier and bill number is already saved.', { existing_id: dup.rows[0].id });
        }
        let pid: string | null = null;
        if (body.add_stock) {
          const lines = body.lines.filter((l) => l.item_id && l.qty_milli).map((l) => ({
            item_id: l.item_id!, qty_milli: l.qty_milli!,
            ...(l.total_paise ? { unit_cost_paise: Math.round((l.total_paise * 1000) / l.qty_milli!) } : {}),
          }));
          if (!lines.length) throw E.bad('NO_LINES', 'Choose an item and quantity for at least one line.');
          pid = (await receiveStock(ctx, { lines, supplier_invoice_no: body.bill_no, note: `Bill: ${body.supplier_name}` })).pid;
        }
        await ctx.db.query(
          `update supplier_bills set status = 'saved', supplier_name = $2, bill_no = $3, bill_date = $4, total_paise = $5, paid_paise = $6, lines = $7,
                  purchase_id = $8, saved_at = now() where id = $1`,
          [id, body.supplier_name, body.bill_no || null, body.bill_date, body.total_paise, body.paid_paise, JSON.stringify(body.lines), pid],
        );
        await ctx.audit('supplier_bill.save', 'supplier_bill', id, null, { supplier: body.supplier_name, bill_no: body.bill_no ?? null, total_paise: body.total_paise, paid_paise: body.paid_paise, purchase_id: pid });
        return { ok: true, stock_added: !!pid };
      });
    });
  });

  /** How much of a saved bill has been paid so far. */
  app.post('/supplier-bills/:id/paid', async (req) => {
    const { id } = parse(IdParam, req.params);
    const { paid_paise } = parse(schemas.SupplierBillPaid, req.body);
    return inShop(svc, req, async (ctx) => {
      await need(ctx);
      const b = await lock(ctx, id);
      if (b.status !== 'saved') throw E.conflict('NOT_SAVED', 'Save the bill first.');
      if (paid_paise > b.total_paise) throw E.bad('PAID_TOO_MUCH', 'Paid amount is more than the bill.');
      await ctx.db.query('update supplier_bills set paid_paise = $2 where id = $1', [id, paid_paise]);
      await ctx.audit('supplier_bill.paid', 'supplier_bill', id, { paid_paise: b.paid_paise }, { paid_paise });
      return { ok: true };
    });
  });

  app.delete('/supplier-bills/:id', async (req) => {
    const { id } = parse(IdParam, req.params);
    return inShop(svc, req, async (ctx) => {
      await need(ctx);
      const b = await lock(ctx, id);
      if (b.status === 'saved') throw E.conflict('SAVED', 'A saved bill cannot be deleted.');
      await ctx.db.query('delete from supplier_bills where id = $1', [id]);
      await ctx.audit('supplier_bill.discard', 'supplier_bill', id);
      return { ok: true };
    });
  });
}
