import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { normalise, permissionSet, pinPermissionSet, schemas } from '@voiceshop/core';
import { authenticate, inShop, parse, type ShopCtx, type Services } from '../context';
import { withTx, type Db } from '../db/pool';
import { uuidv7 } from '../lib/crypto';
import { E } from '../lib/errors';
import { phoneHash } from './auth';

const SERIES_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

export function maskPhone(p: string | null | undefined): string | null {
  return p ? `******${p.slice(-4)}` : null;
}

/** Each device gets its own invoice series per shop (A1, A2, … B1 …) so numbers never clash. */
export async function ensureSeries(db: Db, shopId: string, deviceId: string): Promise<string> {
  const r = await db.query('select series_code from device_series where shop_id = $1 and device_id = $2', [shopId, deviceId]);
  if (r.rows[0]) return r.rows[0].series_code;
  await db.query('select pg_advisory_xact_lock(hashtextextended($1, 11))', [shopId]);
  const used = new Set((await db.query('select series_code from device_series where shop_id = $1', [shopId])).rows.map((x) => x.series_code));
  for (const l of SERIES_LETTERS)
    for (const d of '123456789') {
      const code = l + d;
      if (!used.has(code)) {
        await db.query('insert into device_series (shop_id, device_id, series_code) values ($1,$2,$3)', [shopId, deviceId, code]);
        return code;
      }
    }
  throw E.conflict('SERIES_EXHAUSTED', 'Too many devices for this shop.');
}

const EXAMPLE_ITEMS: Array<[string, 'pcs' | 'kg' | 'l', number, number, string[], number]> = [
  ['Atta loose', 'kg', 4000, 3400, ['atta', 'aata', 'gehun atta'], 25000],
  ['Chawal', 'kg', 6000, 5000, ['chawal', 'rice'], 30000],
  ['Cheeni', 'kg', 4600, 4100, ['cheeni', 'chini', 'sugar'], 20000],
  ['Maggi', 'pcs', 1400, 1150, ['maggi'], 48000],
  ['Parle-G', 'pcs', 1000, 850, ['parle g', 'parle', 'biscuit'], 60000],
  ['Surf Excel 1 kg', 'pcs', 13000, 11500, ['surf', 'surf excel'], 10000],
  ['Tata Namak', 'pcs', 2800, 2400, ['namak', 'salt'], 15000],
  ['Sarson Tel', 'l', 18000, 16000, ['tel', 'oil', 'sarson tel'], 10000],
  ['Doodh', 'l', 6600, 6000, ['doodh', 'milk'], 8000],
  ['Anda', 'pcs', 700, 550, ['anda', 'ande', 'egg'], 60000],
];

async function seedExample(ctx: ShopCtx) {
  for (const [name, unit, price, cost, aliases, stock] of EXAMPLE_ITEMS) {
    const id = uuidv7();
    await ctx.db.query(
      `insert into items (id, shop_id, name, unit, price_paise, avg_cost_paise, low_level_milli, is_example, updated_by)
       values ($1,$2,$3,$4,$5,$6,$7,true,$8)`,
      [id, ctx.shopId, name, unit, price, cost, unit === 'pcs' ? 5000 : 2000, ctx.userId],
    );
    for (const a of aliases)
      await ctx.db.query(`insert into item_aliases (id, shop_id, item_id, alias_norm, source) values ($1,$2,$3,$4,'catalogue')`, [uuidv7(), ctx.shopId, id, normalise(a)]);
    await ctx.db.query(
      `insert into stock_movements (id, shop_id, item_id, delta_milli, reason, ref_type, unit_cost_paise, user_id, device_id)
       values ($1,$2,$3,$4,'opening','manual',$5,$6,$7)`,
      [uuidv7(), ctx.shopId, id, stock, cost, ctx.userId, ctx.deviceId],
    );
  }
  for (const [name, nick] of [['Sharma ji', 'sharma'], ['Verma ji', 'verma']] as const)
    await ctx.db.query(
      `insert into customers (id, shop_id, name, nickname, credit_limit_paise, is_example) values ($1,$2,$3,$4,200000,true)`,
      [uuidv7(), ctx.shopId, name, nick],
    );
}

function shopOut(s: any) {
  return {
    id: s.id, name: s.name, address: s.address, phone_display: s.phone_display, state_code: s.state_code?.trim() ?? null,
    gst_scheme: s.gst_scheme, gstin: s.gstin, upi_vpa: s.upi_vpa, bill_footer: s.bill_footer,
    settings: schemas.ShopSettings.parse(s.settings ?? {}), created_at: s.created_at,
  };
}

export default async function shopRoutes(app: FastifyInstance, svc: Services) {
  app.addHook('preHandler', async (req) => {
    await authenticate(svc, req);
  });

  app.get('/me', async (req) => {
    const a = req.auth!;
    return withTx(svc.pool, { userId: a.userId, shopId: a.shopId }, async (db) => {
      const u = (await db.query('select id, name, phone_enc, pin_hash is not null as has_pin from users where id = $1', [a.userId])).rows[0];
      const shops = await db.query(
        `select s.id, s.name, m.role from shop_members m join shops s on s.id = m.shop_id
          where m.user_id = $1 and m.status = 'active' and s.deleted_at is null order by s.created_at`,
        [a.userId],
      );
      const pending = await db.query(
        `select id, label, user_agent, approve_after, created_at from devices
          where user_id = $1 and approved_at is null and revoked_at is null and id <> $2`,
        [a.userId, a.deviceId],
      );
      let current = null;
      if (a.shopId) {
        const m = shops.rows.find((s) => s.id === a.shopId);
        const pm = (await db.query('select permissions from shop_members where shop_id = $1 and user_id = $2', [a.shopId, a.userId])).rows[0];
        if (m) current = { id: m.id, name: m.name, role: m.role, permissions: permissionSet(m.role, pm?.permissions ?? {}), pin_permissions: pinPermissionSet(m.role, pm?.permissions ?? {}) };
      }
      return {
        user: { id: u.id, name: u.name, phone_masked: maskPhone(svc.cipher.decrypt(`user:${u.id}`, u.phone_enc)), has_pin: u.has_pin },
        device_id: a.deviceId,
        shops: shops.rows,
        current_shop: current,
        pending_devices: pending.rows,
      };
    });
  });

  app.post('/shops', async (req) => {
    const body = parse(schemas.ShopCreate, req.body);
    const a = req.auth!;
    const owned = await withTx(svc.pool, { userId: a.userId }, (db) =>
      db.query(`select count(*)::int n from shop_members where user_id = $1 and role = 'owner'`, [a.userId]),
    );
    if (owned.rows[0].n >= 5) throw E.conflict('SHOP_LIMIT', 'You already have the maximum number of shops.');
    const id = uuidv7();
    const settings = schemas.ShopSettings.parse(body.settings ?? {});
    return withTx(svc.pool, { shopId: id, userId: a.userId }, async (db) => {
      await db.query(
        `insert into shops (id, name, address, phone_display, state_code, gst_scheme, gstin, upi_vpa, bill_footer, settings, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, body.name, body.address ?? null, body.phone_display ?? null, body.state_code ?? null, body.gst_scheme, body.gstin ?? null,
          body.upi_vpa ?? null, body.bill_footer ?? null, settings, a.userId],
      );
      await db.query(`insert into shop_members (shop_id, user_id, role, added_by) values ($1,$2,'owner',$2)`, [id, a.userId]);
      await ensureSeries(db, id, a.deviceId);
      const ctxLike = { db, shopId: id, userId: a.userId, deviceId: a.deviceId } as ShopCtx;
      if (body.start === 'example') await seedExample(ctxLike);
      await db.query(`insert into audit_log (shop_id, actor_id, device_id, action, entity, entity_id, after, ip) values ($1,$2,$3,'shop.create','shop',$1,$4,$5)`, [
        id, a.userId, a.deviceId, { name: body.name, start: body.start }, req.ip || null,
      ]);
      const s = (await db.query('select * from shops where id = $1', [id])).rows[0];
      return { shop: shopOut(s) };
    });
  });

  app.get('/shops/current', async (req) =>
    inShop(svc, req, async (ctx) => {
      const s = (await ctx.db.query('select * from shops where id = $1', [ctx.shopId])).rows[0];
      return { shop: shopOut(s) };
    }),
  );

  app.patch('/shops/current', async (req) => {
    const body = parse(schemas.ShopUpdate, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('shop.edit');
      const before = (await ctx.db.query('select * from shops where id = $1 for update', [ctx.shopId])).rows[0];
      // .partial() still fills defaults, so keep only the keys that were really sent
      const sent = Object.fromEntries(Object.entries(body.settings ?? {}).filter(([k]) => k in ((req.body as any).settings ?? {})));
      const was = schemas.ShopSettings.parse(before.settings ?? {});
      if (sent.ai_enabled !== undefined && sent.ai_enabled !== was.ai_enabled && ctx.role !== 'owner') throw E.forbidden('Only the owner can switch AI on or off.');
      const settings = body.settings ? schemas.ShopSettings.parse({ ...was, ...sent }) : before.settings;
      const next = {
        name: body.name ?? before.name,
        address: body.address === undefined ? before.address : body.address,
        phone_display: body.phone_display === undefined ? before.phone_display : body.phone_display,
        state_code: body.state_code === undefined ? before.state_code : body.state_code,
        gst_scheme: body.gst_scheme ?? before.gst_scheme,
        bill_footer: body.bill_footer === undefined ? before.bill_footer : body.bill_footer,
      };
      const s = (
        await ctx.db.query(
          `update shops set name=$2, address=$3, phone_display=$4, state_code=$5, gst_scheme=$6, bill_footer=$7, settings=$8 where id=$1 returning *`,
          [ctx.shopId, next.name, next.address, next.phone_display, next.state_code, next.gst_scheme, next.bill_footer, settings],
        )
      ).rows[0];
      await ctx.audit('shop.update', 'shop', ctx.shopId, shopOut(before), shopOut(s));
      return { shop: shopOut(s) };
    });
  });

  /** UPI ID / GSTIN: owner only, with fresh owner PIN approval (a helper could redirect payments). */
  app.put('/shops/current/payment-settings', async (req) => {
    const body = parse(schemas.ShopPaymentUpdate, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('shop.payment_settings');
      const before = (await ctx.db.query('select upi_vpa, gstin from shops where id = $1 for update', [ctx.shopId])).rows[0];
      const upi = body.upi_vpa === undefined ? before.upi_vpa : body.upi_vpa;
      const gstin = body.gstin === undefined ? before.gstin : body.gstin;
      const s = (await ctx.db.query('update shops set upi_vpa = $2, gstin = $3 where id = $1 returning *', [ctx.shopId, upi, gstin])).rows[0];
      if (upi !== before.upi_vpa) await ctx.audit('upi.change', 'shop', ctx.shopId, { upi_vpa: before.upi_vpa }, { upi_vpa: upi });
      if (gstin !== before.gstin) await ctx.audit('gstin.change', 'shop', ctx.shopId, { gstin: before.gstin }, { gstin });
      return { shop: shopOut(s) };
    });
  });

  app.delete('/shops/current/example-data', async (req) =>
    inShop(svc, req, async (ctx) => {
      await ctx.require('shop.edit');
      const i = await ctx.db.query('update items set deleted_at = now() where shop_id = $1 and is_example and deleted_at is null', [ctx.shopId]);
      const c = await ctx.db.query('update customers set deleted_at = now() where shop_id = $1 and is_example and deleted_at is null', [ctx.shopId]);
      await ctx.audit('example.remove', 'shop', ctx.shopId, null, { items: i.rowCount, customers: c.rowCount });
      return { items_removed: i.rowCount, customers_removed: c.rowCount };
    }),
  );

  // ---- Members ----
  const UserParam = z.strictObject({ userId: z.uuid() });

  app.get('/members', async (req) =>
    inShop(svc, req, async (ctx) => {
      if (!ctx.can('audit.view')) throw E.forbidden();
      const r = await ctx.db.query(
        `select m.user_id, m.role, m.status, m.display_name, m.permissions, m.created_at, u.phone_enc
           from shop_members m join users u on u.id = m.user_id where m.shop_id = $1 and m.status <> 'removed' order by m.created_at`,
        [ctx.shopId],
      );
      return {
        members: r.rows.map((m) => ({
          user_id: m.user_id, role: m.role, status: m.status, name: m.display_name, created_at: m.created_at,
          permissions: permissionSet(m.role, m.permissions), phone_masked: maskPhone(svc.cipher.decrypt(`user:${m.user_id}`, m.phone_enc)),
        })),
      };
    }),
  );

  app.post('/members', async (req) => {
    const body = parse(schemas.MemberAdd, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('members.manage');
      const n = await ctx.db.query(`select count(*)::int n from shop_members where shop_id = $1 and status <> 'removed'`, [ctx.shopId]);
      if (n.rows[0].n >= 20) throw E.conflict('MEMBER_LIMIT', 'Too many staff for this shop.');
      const ph = phoneHash(svc, body.phone);
      let u = (await ctx.db.query('select id from users where phone_hash = $1 and deleted_at is null', [ph])).rows[0];
      if (!u) {
        const id = uuidv7();
        await ctx.db.query('insert into users (id, phone_hash, phone_enc) values ($1,$2,$3)', [id, ph, svc.cipher.encrypt(`user:${id}`, body.phone)]);
        u = { id };
      }
      if (u.id === ctx.userId) throw E.bad('SELF', 'You are already the owner.');
      const ex = (await ctx.db.query('select role, status from shop_members where shop_id = $1 and user_id = $2', [ctx.shopId, u.id])).rows[0];
      if (ex && ex.status !== 'removed') throw E.conflict('ALREADY_MEMBER', 'This person is already in your shop.');
      if (ex)
        await ctx.db.query(
          `update shop_members set role = $3, status = 'active', display_name = $4, permissions = '{}', added_by = $5 where shop_id = $1 and user_id = $2`,
          [ctx.shopId, u.id, body.role, body.name ?? null, ctx.userId],
        );
      else
        await ctx.db.query(`insert into shop_members (shop_id, user_id, role, display_name, added_by) values ($1,$2,$3,$4,$5)`, [
          ctx.shopId, u.id, body.role, body.name ?? null, ctx.userId,
        ]);
      await ctx.audit('member.add', 'member', u.id, null, { role: body.role, name: body.name ?? null });
      return { user_id: u.id, role: body.role };
    });
  });

  app.patch('/members/:userId', async (req) => {
    const { userId } = parse(UserParam, req.params);
    const body = parse(schemas.MemberUpdate, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('members.manage');
      const m = (await ctx.db.query('select role, status, permissions from shop_members where shop_id = $1 and user_id = $2 for update', [ctx.shopId, userId])).rows[0];
      if (!m || m.status === 'removed') throw E.notFound('Member');
      if (m.role === 'owner') throw E.forbidden('The owner cannot be changed here.');
      const perms = body.permissions ? { ...m.permissions, ...body.permissions } : m.permissions;
      await ctx.db.query('update shop_members set role = $3, status = $4, permissions = $5 where shop_id = $1 and user_id = $2', [
        ctx.shopId, userId, body.role ?? m.role, body.status ?? m.status, perms,
      ]);
      await ctx.audit('member.update', 'member', userId, m, { role: body.role ?? m.role, status: body.status ?? m.status, permissions: perms });
      return { ok: true };
    });
  });

  app.delete('/members/:userId', async (req) => {
    const { userId } = parse(UserParam, req.params);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('members.manage');
      const r = await ctx.db.query(
        `update shop_members set status = 'removed' where shop_id = $1 and user_id = $2 and role <> 'owner' and status <> 'removed' returning user_id`,
        [ctx.shopId, userId],
      );
      if (!r.rowCount) throw E.notFound('Member');
      await ctx.audit('member.remove', 'member', userId);
      return { ok: true };
    });
  });
}

