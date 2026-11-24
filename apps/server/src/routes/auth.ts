import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { schemas } from '@voiceshop/core';
import { authenticate, IdParam, parse, type Services } from '../context';
import { withTx } from '../db/pool';
import { burnHashTime, hashSecret, hmac, randomToken, safeEqual, sha256, otpDigits, uuidv7, verifySecret } from '../lib/crypto';
import { AppError, E } from '../lib/errors';
import { ACCESS_TTL_S, REFRESH_TTL_S } from '../lib/tokens';

export const REFRESH_COOKIE = 'vs_rt';
const OTP_TTL_S = 300;
const OTP_MAX_ATTEMPTS = 5;
const OTP_PER_PHONE_PER_HOUR = 5;
const OTP_RESEND_S = 30;

export function phoneHash(svc: Services, phone: string): Buffer {
  return hmac(svc.phonePepper, `user:${phone}`);
}

function setRefreshCookie(svc: Services, reply: FastifyReply, token: string) {
  reply.setCookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: svc.cfg.NODE_ENV === 'production' || svc.cfg.PUBLIC_ORIGIN.startsWith('https://'),
    sameSite: 'strict',
    path: '/v1/auth',
    maxAge: REFRESH_TTL_S,
  });
}

function clearRefreshCookie(reply: FastifyReply) {
  reply.clearCookie(REFRESH_COOKIE, { path: '/v1/auth', sameSite: 'strict', httpOnly: true });
}

/** Cookie-authenticated endpoints must prove same-origin: custom header + Origin / Fetch-Metadata checks. */
export function assertSameOrigin(svc: Services, req: FastifyRequest) {
  if (req.headers['x-vs-csrf'] !== '1') throw E.forbidden('Missing request header.');
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== svc.cfg.PUBLIC_ORIGIN) throw E.forbidden('Cross-site request blocked.');
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') throw E.forbidden('Cross-site request blocked.');
}

async function limit(svc: Services, key: string, n: number, windowS: number) {
  const wait = await svc.limiter.hit(key, n, windowS);
  if (wait > 0) throw E.rate(wait);
}

export type PinCheck = { ok: true } | { ok: false; code: 'PIN_WRONG' | 'PIN_LOCKED' | 'NO_PIN'; locked_until?: string };

/**
 * Verify a user's PIN with lockout. Runs in its own transaction so failure counters persist.
 * 5 failures → lock with exponential back-off. 10 failures typed on the user's own device → all sessions revoked.
 */
export async function checkPin(svc: Services, userId: string, pin: string, ownDevice: boolean): Promise<PinCheck> {
  return withTx(svc.pool, {}, async (db) => {
    const r = await db.query('select pin_hash, pin_failed, pin_locked_until from users where id = $1 and deleted_at is null for update', [userId]);
    const u = r.rows[0];
    if (!u || !u.pin_hash) {
      await burnHashTime(pin);
      return { ok: false, code: 'NO_PIN' } as const;
    }
    const now = svc.now();
    if (u.pin_locked_until && new Date(u.pin_locked_until) > now) {
      return { ok: false, code: 'PIN_LOCKED', locked_until: new Date(u.pin_locked_until).toISOString() } as const;
    }
    if (await verifySecret(pin, u.pin_hash)) {
      await db.query('update users set pin_failed = 0, pin_locked_until = null where id = $1', [userId]);
      return { ok: true } as const;
    }
    const failed = u.pin_failed + 1;
    let lockedUntil: Date | null = null;
    if (failed >= 5) lockedUntil = new Date(now.getTime() + Math.min(60, 2 ** (failed - 5)) * 60_000);
    await db.query('update users set pin_failed = $2, pin_locked_until = $3 where id = $1', [userId, failed, lockedUntil]);
    if (failed >= 10 && ownDevice) {
      await db.query(
        `update refresh_tokens set revoked_at = now() where revoked_at is null and device_id in (select id from devices where user_id = $1)`,
        [userId],
      );
    }
    return lockedUntil
      ? ({ ok: false, code: 'PIN_LOCKED', locked_until: lockedUntil.toISOString() } as const)
      : ({ ok: false, code: 'PIN_WRONG' } as const);
  });
}

export function pinError(r: Exclude<PinCheck, { ok: true }>): AppError {
  if (r.code === 'PIN_LOCKED') return new AppError(423, 'PIN_LOCKED', 'Too many wrong PINs. Try again later.', { locked_until: r.locked_until });
  if (r.code === 'NO_PIN') return new AppError(400, 'NO_PIN', 'Set a PIN first.');
  return new AppError(401, 'PIN_WRONG', 'Wrong PIN.');
}

async function issueRefresh(svc: Services, db: { query: Function }, deviceId: string, family: string): Promise<string> {
  const token = randomToken(32);
  await db.query(
    `insert into refresh_tokens (id, family_id, device_id, token_hash, expires_at) values ($1,$2,$3,$4, now() + make_interval(secs => $5))`,
    [uuidv7(), family, deviceId, sha256(token), REFRESH_TTL_S],
  );
  return token;
}

async function activeShop(svc: Services, userId: string, shopId: string | null | undefined): Promise<string | undefined> {
  if (!shopId) return undefined;
  const r = await withTx(svc.pool, { userId }, (db) =>
    db.query(
      `select 1 from shop_members m join shops s on s.id = m.shop_id
        where m.shop_id = $1 and m.user_id = $2 and m.status = 'active' and s.deleted_at is null`,
      [shopId, userId],
    ),
  );
  if (!r.rowCount) throw E.forbidden('You are not a member of this shop.');
  return shopId;
}

export default async function authRoutes(app: FastifyInstance, svc: Services) {
  // ---- OTP ----
  app.post('/auth/otp/request', async (req) => {
    const { phone } = parse(schemas.OtpRequest, req.body);
    await limit(svc, `otp-ip-min:${req.ip}`, 3, 60);
    await limit(svc, `otp-ip-hour:${req.ip}`, 20, 3600);
    const ph = phoneHash(svc, phone);
    const code = otpDigits();
    await withTx(svc.pool, {}, async (db) => {
      // serialise per phone so the per-hour limit cannot be raced
      await db.query('select pg_advisory_xact_lock(hashtextextended($1, 7))', [ph.toString('hex')]);
      const recent = await db.query(
        `select count(*)::int as n, max(created_at) as last from otp_codes where phone_hash = $1 and created_at > now() - interval '1 hour'`,
        [ph],
      );
      const { n, last } = recent.rows[0];
      if (last && svc.now().getTime() - new Date(last).getTime() < OTP_RESEND_S * 1000) throw E.rate(OTP_RESEND_S);
      if (n >= OTP_PER_PHONE_PER_HOUR) throw E.rate(3600);
      await db.query(
        `insert into otp_codes (id, phone_hash, code_hash, ip, expires_at) values ($1,$2,$3,$4, now() + make_interval(secs => $5))`,
        [uuidv7(), ph, hmac(svc.otpPepper, `${ph.toString('hex')}:${code}`), req.ip || null, OTP_TTL_S],
      );
    });
    try {
      await svc.sms.sendOtp(phone, code);
    } catch {
      throw new AppError(503, 'SMS_UNAVAILABLE', 'Could not send the code right now. Try again in a minute.', undefined, true);
    }
    // Same response whether or not the number has an account.
    return { ok: true, resend_after_s: OTP_RESEND_S, expires_in_s: OTP_TTL_S };
  });

  app.post('/auth/otp/verify', async (req, reply) => {
    const body = parse(schemas.OtpVerify, req.body);
    await limit(svc, `otpv-ip:${req.ip}`, 30, 3600);
    const ph = phoneHash(svc, body.phone);
    const outcome = await withTx(svc.pool, {}, async (db) => {
      const r = await db.query(
        `select id, code_hash, attempts from otp_codes
          where phone_hash = $1 and consumed_at is null and expires_at > now()
          order by created_at desc limit 1 for update`,
        [ph],
      );
      const otp = r.rows[0];
      if (!otp) return { ok: false as const };
      const good = safeEqual(Buffer.from(otp.code_hash), hmac(svc.otpPepper, `${ph.toString('hex')}:${body.code}`));
      if (!good) {
        const attempts = otp.attempts + 1;
        await db.query(`update otp_codes set attempts = $2::smallint, consumed_at = case when $2::int >= $3::int then now() else null end where id = $1`, [
          otp.id, attempts, OTP_MAX_ATTEMPTS,
        ]);
        return { ok: false as const };
      }
      await db.query(`update otp_codes set consumed_at = now() where phone_hash = $1 and consumed_at is null`, [ph]);

      let u = (await db.query('select id, pin_hash is not null as has_pin from users where phone_hash = $1 and deleted_at is null', [ph])).rows[0];
      if (!u) {
        const id = uuidv7();
        await db.query('insert into users (id, phone_hash, phone_enc) values ($1,$2,$3)', [id, ph, svc.cipher.encrypt(`user:${id}`, body.phone)]);
        u = { id, has_pin: false };
      }
      if (body.is_owner) {
        // "I am the owner" skips the new-device wait, so the registered number must really own a shop (or have none yet).
        // Throwing rolls back, so the same code still works with the box unticked.
        await db.query(`select set_config('app.user_id', $1, true)`, [u.id]);
        const m = await db.query(
          `select count(*)::int as n, count(*) filter (where role = 'owner')::int as owned from shop_members where user_id = $1 and status = 'active'`,
          [u.id],
        );
        await db.query(`select set_config('app.user_id', '', true)`);
        if (m.rows[0].n > 0 && m.rows[0].owned === 0) throw new AppError(403, 'NOT_OWNER', 'This number is not a shop owner. Untick the owner box and try again.');
      }
      // Only devices with a live session count; a logged-out or long-idle browser does not hold the account hostage.
      const others = await db.query(
        `select count(*)::int as n from devices d
          where d.user_id = $1 and d.approved_at is not null and d.revoked_at is null
            and exists (select 1 from refresh_tokens t where t.device_id = d.id and t.revoked_at is null and t.used_at is null and t.expires_at > now())`,
        [u.id],
      );
      const deviceId = uuidv7();
      const needsApproval = !body.is_owner && others.rows[0].n > 0 && svc.cfg.NEW_DEVICE_COOLOFF_HOURS > 0;
      await db.query(
        `insert into devices (id, user_id, label, user_agent, approved_at, approve_after)
         values ($1,$2,$3,$4, case when $5 then null else now() end, case when $5 then now() + make_interval(hours => $6) else null end)`,
        [deviceId, u.id, body.device_label ?? null, String(req.headers['user-agent'] ?? '').slice(0, 200), needsApproval, svc.cfg.NEW_DEVICE_COOLOFF_HOURS],
      );
      const family = uuidv7();
      const refresh = await issueRefresh(svc, db, deviceId, family);
      const after = needsApproval ? (await db.query('select approve_after from devices where id = $1', [deviceId])).rows[0].approve_after : null;
      return { ok: true as const, user: u, deviceId, family, refresh, needsApproval, after };
    });
    if (!outcome.ok) throw E.bad('OTP_INVALID', 'The code is wrong or has expired.');
    setRefreshCookie(svc, reply, outcome.refresh);
    if (outcome.needsApproval) {
      return { status: 'pending_approval', device_id: outcome.deviceId, approve_after: new Date(outcome.after).toISOString() };
    }
    const access = await svc.tokens.access({ sub: outcome.user.id, did: outcome.deviceId, fam: outcome.family });
    return { status: 'ok', access_token: access, expires_in: ACCESS_TTL_S, user: { id: outcome.user.id, has_pin: outcome.user.has_pin } };
  });

  // ---- Refresh (rotating, reuse detection) ----
  app.post('/auth/token/refresh', async (req, reply) => {
    assertSameOrigin(svc, req);
    await limit(svc, `refresh-ip:${req.ip}`, 120, 60);
    const body = parse(schemas.RefreshBody, req.body ?? {});
    const raw = req.cookies[REFRESH_COOKIE];
    if (!raw || raw.length > 100) {
      clearRefreshCookie(reply);
      throw E.unauthorized();
    }
    const res = await withTx(svc.pool, {}, async (db) => {
      const r = await db.query(
        `select t.id, t.family_id, t.device_id, t.used_at, t.revoked_at, t.expires_at,
                d.user_id, d.approved_at, d.approve_after, d.revoked_at as device_revoked, u.deleted_at
           from refresh_tokens t join devices d on d.id = t.device_id join users u on u.id = d.user_id
          where t.token_hash = $1 for update of t`,
        [sha256(raw)],
      );
      const t = r.rows[0];
      if (!t) return { kind: 'invalid' as const };
      if (t.used_at || t.revoked_at) {
        // Reuse of a rotated token: assume theft, kill the whole family.
        await db.query('update refresh_tokens set revoked_at = now() where family_id = $1 and revoked_at is null', [t.family_id]);
        return { kind: 'reuse' as const };
      }
      if (new Date(t.expires_at) <= svc.now() || t.device_revoked || t.deleted_at) return { kind: 'invalid' as const };
      if (!t.approved_at) {
        if (t.approve_after && new Date(t.approve_after) <= svc.now()) {
          await db.query('update devices set approved_at = now() where id = $1 and approved_at is null', [t.device_id]);
        } else {
          return { kind: 'pending' as const, after: t.approve_after };
        }
      }
      await db.query('update refresh_tokens set used_at = now() where id = $1', [t.id]);
      await db.query('update devices set last_seen_at = now() where id = $1', [t.device_id]);
      const next = await issueRefresh(svc, db, t.device_id, t.family_id);
      return { kind: 'ok' as const, next, userId: t.user_id as string, deviceId: t.device_id as string, family: t.family_id as string };
    });
    if (res.kind === 'pending') {
      throw new AppError(403, 'DEVICE_PENDING', 'This device is waiting for approval.', { approve_after: new Date(res.after).toISOString() });
    }
    if (res.kind !== 'ok') {
      clearRefreshCookie(reply);
      throw E.unauthorized();
    }
    setRefreshCookie(svc, reply, res.next);
    const shop = await activeShop(svc, res.userId, body.shop_id);
    const access = await svc.tokens.access({ sub: res.userId, did: res.deviceId, fam: res.family, ...(shop ? { shop } : {}) });
    return { access_token: access, expires_in: ACCESS_TTL_S, shop_id: shop ?? null };
  });

  app.post('/auth/logout', async (req, reply) => {
    assertSameOrigin(svc, req);
    const raw = req.cookies[REFRESH_COOKIE];
    if (raw && raw.length <= 100) {
      await withTx(svc.pool, {}, async (db) => {
        const t = await db.query('select family_id, device_id from refresh_tokens where token_hash = $1', [sha256(raw)]);
        if (!t.rows[0]) return;
        await db.query('update refresh_tokens set revoked_at = now() where revoked_at is null and family_id = $1', [t.rows[0].family_id]);
        // a signed-out browser is retired; signing in again creates a fresh device
        await db.query('update devices set revoked_at = coalesce(revoked_at, now()) where id = $1', [t.rows[0].device_id]);
      });
    }
    clearRefreshCookie(reply);
    return { ok: true };
  });

  // ---- Authenticated auth endpoints ----
  app.register(async (r) => {
    r.addHook('preHandler', async (req) => {
      await authenticate(svc, req);
    });

    r.post('/auth/pin', async (req) => {
      const body = parse(schemas.PinSet, req.body);
      const a = req.auth!;
      await limit(svc, `pinset:${a.userId}`, 10, 900);
      const cur = await svc.pool.query('select pin_hash from users where id = $1', [a.userId]);
      if (cur.rows[0]?.pin_hash) {
        if (!body.current_pin) throw E.bad('CURRENT_PIN_REQUIRED', 'Enter your current PIN.');
        const ok = await checkPin(svc, a.userId, body.current_pin, true);
        if (!ok.ok) throw pinError(ok);
      }
      await svc.pool.query('update users set pin_hash = $2, pin_failed = 0, pin_locked_until = null where id = $1', [a.userId, await hashSecret(body.pin)]);
      return { ok: true };
    });

    /** App lock: verify the signed-in user's own PIN. */
    r.post('/auth/pin/verify', async (req) => {
      const { pin } = parse(schemas.PinVerify, req.body);
      await limit(svc, `pinv:${req.auth!.deviceId}`, 20, 900);
      const ok = await checkPin(svc, req.auth!.userId, pin, true);
      if (!ok.ok) throw pinError(ok);
      return { ok: true };
    });

    /** Owner approval: the shop owner's PIN, typed on this device, yields a single-use 5-minute token. */
    r.post('/auth/approve', async (req) => {
      const { pin } = parse(schemas.Approve, req.body);
      const a = req.auth!;
      if (!a.shopId) throw new AppError(403, 'NO_SHOP', 'Choose a shop first.');
      await limit(svc, `approve:${a.deviceId}`, 10, 900);
      const owner = await withTx(svc.pool, { shopId: a.shopId, userId: a.userId }, async (db) => {
        const me = await db.query(`select status from shop_members where shop_id = $1 and user_id = $2`, [a.shopId, a.userId]);
        if (me.rows[0]?.status !== 'active') throw E.forbidden();
        const o = await db.query(`select user_id from shop_members where shop_id = $1 and role = 'owner' and status = 'active'`, [a.shopId]);
        return o.rows[0]?.user_id as string | undefined;
      });
      if (!owner) throw E.forbidden();
      const ok = await checkPin(svc, owner, pin, owner === a.userId);
      await withTx(svc.pool, { shopId: a.shopId, userId: a.userId }, (db) =>
        db.query(
          `insert into audit_log (shop_id, actor_id, device_id, action, entity, entity_id, ip) values ($1,$2,$3,$4,'approval',null,$5)`,
          [a.shopId, a.userId, a.deviceId, ok.ok ? 'approval.granted' : 'approval.failed', req.ip || null],
        ),
      );
      if (!ok.ok) throw pinError(ok);
      const t = await svc.tokens.approval({ sub: owner, shop: a.shopId, did: a.deviceId });
      return { approval_token: t.token, expires_in: 300 };
    });

    r.get('/auth/devices', async (req) => {
      const rows = await svc.pool.query(
        `select id, label, user_agent, approved_at, approve_after, revoked_at, last_seen_at, created_at
           from devices where user_id = $1 order by created_at desc limit 50`,
        [req.auth!.userId],
      );
      return { devices: rows.rows.map((d) => ({ ...d, current: d.id === req.auth!.deviceId })) };
    });

    r.post('/auth/devices/:id/approve', async (req) => {
      const { id } = parse(IdParam, req.params);
      const { pin } = parse(schemas.DeviceAction, req.body);
      const ok = await checkPin(svc, req.auth!.userId, pin, true);
      if (!ok.ok) throw pinError(ok);
      const u = await svc.pool.query(
        `update devices set approved_at = now() where id = $1 and user_id = $2 and approved_at is null and revoked_at is null returning id`,
        [id, req.auth!.userId],
      );
      if (!u.rowCount) throw E.notFound('Device');
      return { ok: true };
    });

    r.post('/auth/devices/:id/revoke', async (req) => {
      const { id } = parse(IdParam, req.params);
      const { pin } = parse(schemas.DeviceAction, req.body);
      const ok = await checkPin(svc, req.auth!.userId, pin, true);
      if (!ok.ok) throw pinError(ok);
      const res = await withTx(svc.pool, {}, async (db) => {
        const u = await db.query(`update devices set revoked_at = now() where id = $1 and user_id = $2 and revoked_at is null returning id`, [id, req.auth!.userId]);
        if (!u.rowCount) return false;
        await db.query(`update refresh_tokens set revoked_at = now() where device_id = $1 and revoked_at is null`, [id]);
        return true;
      });
      if (!res) throw E.notFound('Device');
      return { ok: true };
    });
  });
}
