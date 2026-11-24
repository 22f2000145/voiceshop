import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { access, can, type Permission, type Role } from '@voiceshop/core';
import type { Config } from './config';
import { withTx, type Db } from './db/pool';
import { FieldCipher, sha256 } from './lib/crypto';
import { AppError, E } from './lib/errors';
import type { RateLimiter } from './lib/ratelimit';
import type { AiClient } from './lib/ai';
import type { SmsProvider } from './lib/sms';
import type { TokenService } from './lib/tokens';

export interface Services {
  cfg: Config;
  pool: pg.Pool;
  tokens: TokenService;
  cipher: FieldCipher;
  phonePepper: Buffer;
  otpPepper: Buffer;
  sms: SmsProvider;
  /** null = AI help not configured */
  ai: AiClient | null;
  limiter: RateLimiter;
  now: () => Date;
}

export interface AuthInfo {
  userId: string;
  deviceId: string;
  family: string;
  shopId?: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthInfo;
  }
}

const BEARER = /^Bearer ([A-Za-z0-9_-]{10,1000}\.[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{10,200})$/;

export async function authenticate(svc: Services, req: FastifyRequest): Promise<AuthInfo> {
  const m = BEARER.exec(req.headers.authorization ?? '');
  if (!m) throw E.unauthorized();
  let claims;
  try {
    claims = await svc.tokens.verifyAccess(m[1]!);
  } catch {
    throw E.unauthorized();
  }
  const r = await svc.pool.query(
    `select d.user_id, d.approved_at, d.revoked_at, u.deleted_at,
            exists (select 1 from refresh_tokens t where t.family_id = $2 and t.device_id = d.id and t.revoked_at is null) as live
       from devices d join users u on u.id = d.user_id where d.id = $1`,
    [claims.did, claims.fam],
  );
  const d = r.rows[0];
  if (!d || d.user_id !== claims.sub || !d.approved_at || d.revoked_at || d.deleted_at || !d.live) throw E.unauthorized();
  const auth: AuthInfo = { userId: claims.sub, deviceId: claims.did, family: claims.fam, ...(claims.shop ? { shopId: claims.shop } : {}) };
  req.auth = auth;
  return auth;
}

export interface ShopCtx {
  db: Db;
  svc: Services;
  req: FastifyRequest;
  shopId: string;
  userId: string;
  deviceId: string;
  role: Role;
  overrides: Record<string, boolean>;
  settings: Record<string, unknown>;
  /** set once an owner approval token was consumed in this request */
  approvedBy?: string;
  can(p: Permission): boolean;
  /** throws unless allowed; returns the approving owner id when an approval was used */
  require(p: Permission): Promise<string | undefined>;
  /** demand an owner PIN approval regardless of role (e.g. credit-limit override) */
  approve(): Promise<string>;
  audit(action: string, entity: string, entityId: string | null, before?: unknown, after?: unknown): Promise<void>;
}

export async function inShop<T>(svc: Services, req: FastifyRequest, fn: (ctx: ShopCtx) => Promise<T>): Promise<T> {
  const auth = req.auth;
  if (!auth) throw E.unauthorized();
  if (!auth.shopId) throw new AppError(403, 'NO_SHOP', 'Choose a shop first.');
  return withTx(svc.pool, { shopId: auth.shopId, userId: auth.userId }, async (db) => {
    const mr = await db.query(
      `select m.role, m.permissions, m.status, s.settings, s.deleted_at
         from shop_members m join shops s on s.id = m.shop_id
        where m.shop_id = $1 and m.user_id = $2`,
      [auth.shopId, auth.userId],
    );
    const mem = mr.rows[0];
    if (!mem || mem.status !== 'active' || mem.deleted_at) throw E.forbidden('You are not a member of this shop.');
    const ctx: ShopCtx = {
      db,
      svc,
      req,
      shopId: auth.shopId!,
      userId: auth.userId,
      deviceId: auth.deviceId,
      role: mem.role,
      overrides: mem.permissions ?? {},
      settings: mem.settings ?? {},
      can: (p) => can(mem.role, p, mem.permissions ?? {}),
      async require(p) {
        const level = access(mem.role, p, mem.permissions ?? {});
        if (level === 'allow') return undefined;
        if (level === 'deny') throw E.forbidden();
        // 'pin': needs a fresh owner PIN approval bound to this device and shop.
        if (ctx.approvedBy) return ctx.approvedBy;
        const ownerId = await consumeApproval(ctx);
        ctx.approvedBy = ownerId;
        return ownerId;
      },
      async approve() {
        if (ctx.approvedBy) return ctx.approvedBy;
        ctx.approvedBy = await consumeApproval(ctx);
        return ctx.approvedBy;
      },
      async audit(action, entity, entityId, before, after) {
        await db.query(
          `insert into audit_log (shop_id, actor_id, device_id, action, entity, entity_id, before, after, approved_by, ip)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [ctx.shopId, ctx.userId, ctx.deviceId, action, entity, entityId, before ?? null, after ?? null, ctx.approvedBy ?? null, req.ip || null],
        );
      },
    };
    return fn(ctx);
  });
}

async function consumeApproval(ctx: ShopCtx): Promise<string> {
  const raw = ctx.req.headers['x-owner-approval'];
  if (typeof raw !== 'string' || raw.length > 2000) throw E.approval();
  let a;
  try {
    a = await ctx.svc.tokens.verifyApproval(raw);
  } catch {
    throw E.approval();
  }
  if (a.shop !== ctx.shopId || a.did !== ctx.deviceId) throw E.approval();
  const owner = await ctx.db.query(`select user_id from shop_members where shop_id = $1 and role = 'owner' and status = 'active'`, [ctx.shopId]);
  if (owner.rows[0]?.user_id !== a.sub) throw E.approval();
  const used = await ctx.db.query(
    `insert into used_tokens (jti, expires_at) values ($1, now() + interval '10 minutes') on conflict do nothing returning jti`,
    [a.jti],
  );
  if (!used.rowCount) throw new AppError(403, 'APPROVAL_USED', 'That approval was already used. Enter the PIN again.');
  return a.sub;
}

/** Run an operation once per client_id. A retry with the same body returns the stored result. */
export async function idempotent<T>(ctx: ShopCtx, clientId: string, kind: string, body: unknown, fn: () => Promise<T>): Promise<T> {
  // Bound to the caller: another user replaying the same id gets a mismatch, never someone else's result.
  const h = sha256(kind + '\n' + ctx.userId + '\n' + JSON.stringify(body));
  const ins = await ctx.db.query(
    `insert into applied_ops (shop_id, client_op_id, kind, body_hash) values ($1,$2,$3,$4) on conflict do nothing returning 1`,
    [ctx.shopId, clientId, kind, h],
  );
  if (!ins.rowCount) {
    const prev = await ctx.db.query(`select kind, body_hash, result from applied_ops where shop_id = $1 and client_op_id = $2`, [ctx.shopId, clientId]);
    const p = prev.rows[0];
    if (!p || p.kind !== kind || !Buffer.from(p.body_hash).equals(h) || p.result == null)
      throw E.conflict('IDEMPOTENCY_MISMATCH', 'This request id was already used for a different request.');
    return p.result as T;
  }
  const result = await fn();
  await ctx.db.query(`update applied_ops set result = $3 where shop_id = $1 and client_op_id = $2`, [ctx.shopId, clientId, JSON.stringify(result)]);
  return result;
}

// ---------- request parsing ----------
export function parse<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    throw new AppError(400, 'VALIDATION', 'Some details are not valid.', {
      issues: r.error.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return r.data;
}

export const IdParam = z.strictObject({ id: z.uuid() });

export function noStore(reply: FastifyReply) {
  reply.header('cache-control', 'no-store');
}
