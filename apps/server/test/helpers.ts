import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import pg from 'pg';
import { inject } from 'vitest';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import type { Services } from '../src/context';
import { CaptureSms } from '../src/lib/sms';
import { createServices } from '../src/services';

export const ORIGIN = 'http://localhost:5173';
export const JWT_KEY = Buffer.from(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');

export interface Ctx {
  app: FastifyInstance;
  svc: Services;
  sms: CaptureSms;
  db: ReturnType<typeof inject<'DB'>>;
  owner: pg.Pool;
  /** superuser: test-side inspection only (bypasses RLS) */
  su: pg.Pool;
  close(): Promise<void>;
}

export async function setupApp(env: Record<string, string> = {}): Promise<Ctx> {
  const db = inject('DB');
  const cfg = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: db.app,
    FIELD_KEY: randomBytes(32).toString('base64'),
    PHONE_PEPPER: randomBytes(32).toString('base64'),
    OTP_PEPPER: randomBytes(32).toString('base64'),
    JWT_PRIVATE_KEY: JWT_KEY,
    SMS_PROVIDER: 'capture',
    PUBLIC_ORIGIN: ORIGIN,
    ...env,
  });
  const svc = createServices(cfg);
  const app = await buildApp(svc);
  await app.ready();
  const owner = new pg.Pool({ connectionString: db.owner, max: 2 });
  const su = new pg.Pool({ connectionString: db.superuser, max: 2 });
  return {
    app, svc, sms: svc.sms as CaptureSms, db, owner, su,
    async close() {
      await app.close();
      await svc.pool.end();
      await owner.end();
      await su.end();
    },
  };
}

const usedPhones = new Set<string>();
/** A fresh valid Indian mobile number per call. */
export function newPhone(): string {
  for (;;) {
    const p = '9' + String(randomBytes(4).readUInt32BE() % 1_000_000_000).padStart(9, '0');
    if (!usedPhones.has(p)) {
      usedPhones.add(p);
      return p;
    }
  }
}
const randIp = () => `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${randomBytes(1)[0]! % 250 + 1}`;

export const uuid = () => randomUUID();

export interface Session {
  access: string;
  cookie: string;
  userId: string;
  shopId?: string;
  phone: string;
}

export type Call = (method: string, url: string, body?: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse & { json<T = any>(): T }>;

export function caller(c: Ctx, s?: Partial<Session>, ip = randIp()): Call {
  return async (method, url, body, headers = {}) => {
    const h: Record<string, string> = { ...headers };
    if (s?.access && !('authorization' in h)) h.authorization = `Bearer ${s.access}`;
    return c.app.inject({ method: method as any, url, payload: body === undefined ? undefined : (body as any), headers: h, remoteAddress: ip }) as any;
  };
}

function cookieFrom(res: LightMyRequestResponse): string {
  const sc = res.headers['set-cookie'];
  const list = Array.isArray(sc) ? sc : sc ? [sc] : [];
  const rt = list.find((x) => x.startsWith('vs_rt='));
  if (!rt) throw new Error('no refresh cookie');
  return rt.split(';')[0]!;
}

export async function login(c: Ctx, phone = newPhone(), ip = randIp()): Promise<Session & { status: string; raw: any }> {
  const call = caller(c, undefined, ip);
  // tests log in repeatedly: step past the 30 s resend wait for this number
  await c.owner.query(`update otp_codes set created_at = created_at - interval '31 seconds' where created_at > now() - interval '31 seconds'`);
  const r1 = await call('POST', '/v1/auth/otp/request', { phone });
  if (r1.statusCode !== 200) throw new Error(`otp request ${r1.statusCode} ${r1.body}`);
  const code = c.sms.last.get(`+91${phone}`)!;
  const r2 = await call('POST', '/v1/auth/otp/verify', { phone, code, device_label: 'test' });
  if (r2.statusCode !== 200) throw new Error(`otp verify ${r2.statusCode} ${r2.body}`);
  const j = r2.json();
  const cookie = cookieFrom(r2);
  let userId = '';
  if (j.access_token) userId = JSON.parse(Buffer.from(j.access_token.split('.')[1], 'base64url').toString()).sub;
  return { access: j.access_token, cookie, userId, phone, status: j.status, raw: j };
}

export async function refresh(c: Ctx, s: { cookie: string }, shopId?: string | null) {
  const res = await c.app.inject({
    method: 'POST',
    url: '/v1/auth/token/refresh',
    payload: shopId ? { shop_id: shopId } : {},
    headers: { cookie: s.cookie, 'x-vs-csrf': '1', origin: ORIGIN },
  });
  return { res, cookie: res.statusCode === 200 ? cookieFrom(res) : s.cookie, json: res.json() };
}

/** Sign in, set PIN, create a shop and get a shop-scoped token. */
export async function ownerWithShop(c: Ctx, opts: { start?: 'empty' | 'example'; pin?: string; settings?: Record<string, unknown> } = {}): Promise<Session & { pin: string }> {
  const s = await login(c);
  const pin = opts.pin ?? '4826';
  const call = caller(c, s);
  const p = await call('POST', '/v1/auth/pin', { pin });
  if (p.statusCode !== 200) throw new Error(`pin ${p.body}`);
  const shop = await call('POST', '/v1/shops', { name: 'Test Kirana', upi_vpa: 'ramesh@okaxis', start: opts.start ?? 'empty', ...(opts.settings ? { settings: opts.settings } : {}) });
  if (shop.statusCode !== 200) throw new Error(`shop ${shop.body}`);
  const shopId = shop.json().shop.id;
  const r = await refresh(c, s, shopId);
  return { ...s, access: r.json.access_token, cookie: r.cookie, shopId, pin };
}

/** Add a member (needs owner approval) and sign them in with a shop token. */
export async function addMember(c: Ctx, owner: Session & { pin: string }, role: 'manager' | 'staff', pin = '7391'): Promise<Session & { pin: string }> {
  const phone = newPhone();
  const call = caller(c, owner);
  const ap = await approval(c, owner, owner.pin);
  const r = await call('POST', '/v1/members', { phone, role, name: role }, { 'x-owner-approval': ap });
  if (r.statusCode !== 200) throw new Error(`member add ${r.statusCode} ${r.body}`);
  const s = await login(c, phone);
  await caller(c, s)('POST', '/v1/auth/pin', { pin });
  const t = await refresh(c, s, owner.shopId);
  if (t.res.statusCode !== 200) throw new Error(`member refresh ${t.res.body}`);
  return { ...s, access: t.json.access_token, cookie: t.cookie, shopId: owner.shopId, pin };
}

export async function approval(c: Ctx, s: Session, pin: string): Promise<string> {
  const r = await caller(c, s)('POST', '/v1/auth/approve', { pin });
  if (r.statusCode !== 200) throw new Error(`approve ${r.statusCode} ${r.body}`);
  return r.json().approval_token;
}

export async function makeItem(call: Call, body: Record<string, unknown> = {}) {
  const r = await call('POST', '/v1/items', { name: `Item ${uuid().slice(0, 8)}`, unit: 'pcs', price_paise: 1000, opening_stock_milli: 50000, ...body });
  if (r.statusCode !== 201) throw new Error(`item ${r.statusCode} ${r.body}`);
  return r.json().item;
}

export async function makeCustomer(call: Call, body: Record<string, unknown> = {}) {
  const r = await call('POST', '/v1/customers', { name: `Cust ${uuid().slice(0, 6)}`, ...body });
  if (r.statusCode !== 201) throw new Error(`customer ${r.statusCode} ${r.body}`);
  return r.json().customer;
}

export function cashBill(items: Array<{ id: string; qty?: number; price?: number }>, total: number, extra: Record<string, unknown> = {}) {
  return {
    client_id: uuid(),
    lines: items.map((i) => ({ item_id: i.id, qty_milli: i.qty ?? 1000, ...(i.price !== undefined ? { unit_price_paise: i.price } : {}) })),
    payments: [{ mode: 'cash', amount_paise: total }],
    ...extra,
  };
}
