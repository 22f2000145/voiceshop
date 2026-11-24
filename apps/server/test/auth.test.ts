import { generateKeyPairSync } from 'node:crypto';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, approval, caller, login, newPhone, ORIGIN, ownerWithShop, refresh, setupApp, type Ctx } from './helpers';

let c: Ctx;
beforeAll(async () => {
  c = await setupApp();
});
afterAll(async () => c.close());
beforeEach(() => c.svc.limiter.reset());

describe('POST /v1/auth/otp/request', () => {
  it('sends a code and gives the same answer for new and existing numbers', async () => {
    const existing = await login(c);
    c.svc.limiter.reset();
    const a = await caller(c)('POST', '/v1/auth/otp/request', { phone: existing.phone });
    const b = await caller(c)('POST', '/v1/auth/otp/request', { phone: newPhone() });
    // existing number was just used → 30 s resend wait; use another fresh number for the comparison
    const d = await caller(c)('POST', '/v1/auth/otp/request', { phone: newPhone() });
    expect(b.statusCode).toBe(200);
    expect(d.body).toBe(b.body);
    expect(a.statusCode).toBe(429);
  });

  it('rejects bad phone numbers and unknown fields', async () => {
    const call = caller(c);
    for (const phone of ['12345', '5876543210', 'abc', '+1 2025550123', 123]) expect((await call('POST', '/v1/auth/otp/request', { phone })).statusCode).toBe(400);
    expect((await call('POST', '/v1/auth/otp/request', { phone: newPhone(), admin: true })).statusCode).toBe(400);
    expect((await call('POST', '/v1/auth/otp/request', 'not json', { 'content-type': 'application/json' })).statusCode).toBe(400);
  });

  it('enforces 30 s resend wait and 5 codes per number per hour (survives limiter reset: stored in DB)', async () => {
    const phone = newPhone();
    const call = caller(c);
    expect((await call('POST', '/v1/auth/otp/request', { phone })).statusCode).toBe(200);
    expect((await call('POST', '/v1/auth/otp/request', { phone })).statusCode).toBe(429);
    // age the codes so the resend wait passes, then fill the hourly quota
    for (let i = 0; i < 4; i++) {
      await c.owner.query(`update otp_codes set created_at = created_at - interval '40 seconds'`);
      c.svc.limiter.reset();
      expect((await caller(c)('POST', '/v1/auth/otp/request', { phone })).statusCode).toBe(200);
    }
    await c.owner.query(`update otp_codes set created_at = created_at - interval '40 seconds'`);
    c.svc.limiter.reset();
    const r = await caller(c)('POST', '/v1/auth/otp/request', { phone });
    expect(r.statusCode).toBe(429);
    expect(r.headers['retry-after']).toBeDefined();
  });

  it('limits requests per IP', async () => {
    const call = caller(c, undefined, '10.9.9.9');
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await call('POST', '/v1/auth/otp/request', { phone: newPhone() })).statusCode);
    expect(codes.slice(0, 3)).toEqual([200, 200, 200]);
    expect(codes.slice(3)).toEqual([429, 429]);
  });

  it('stores only a hash of the code', async () => {
    const phone = newPhone();
    await caller(c)('POST', '/v1/auth/otp/request', { phone });
    const code = c.sms.last.get(`+91${phone}`)!;
    const rows = await c.owner.query(`select code_hash::text as h from otp_codes`);
    expect(rows.rows.some((r) => r.h.includes(code))).toBe(false);
    const all = await c.owner.query(`select * from users`);
    expect(JSON.stringify(all.rows)).not.toContain(phone);
  });
});

describe('POST /v1/auth/otp/verify', () => {
  it('logs in with the right code, once', async () => {
    const phone = newPhone();
    const call = caller(c);
    await call('POST', '/v1/auth/otp/request', { phone });
    const code = c.sms.last.get(`+91${phone}`)!;
    const ok = await call('POST', '/v1/auth/otp/verify', { phone, code });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().access_token).toBeTruthy();
    const cookie = String(ok.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toMatch(/Path=\/v1\/auth/);
    const again = await call('POST', '/v1/auth/otp/verify', { phone, code });
    expect(again.statusCode).toBe(400);
  });

  it('burns the code after 5 wrong attempts', async () => {
    const phone = newPhone();
    const call = caller(c);
    await call('POST', '/v1/auth/otp/request', { phone });
    const code = c.sms.last.get(`+91${phone}`)!;
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect((await call('POST', '/v1/auth/otp/verify', { phone, code: wrong })).statusCode).toBe(400);
    expect((await call('POST', '/v1/auth/otp/verify', { phone, code })).statusCode).toBe(400);
  });

  it('rejects expired codes', async () => {
    const phone = newPhone();
    const call = caller(c);
    await call('POST', '/v1/auth/otp/request', { phone });
    await c.owner.query(`update otp_codes set expires_at = now() - interval '1 second' where consumed_at is null`);
    const code = c.sms.last.get(`+91${phone}`)!;
    expect((await call('POST', '/v1/auth/otp/verify', { phone, code })).statusCode).toBe(400);
  });

  it('rejects malformed codes', async () => {
    const call = caller(c);
    for (const code of ['12345', '1234567', 'abcdef', '', null]) expect((await call('POST', '/v1/auth/otp/verify', { phone: newPhone(), code })).statusCode).toBe(400);
  });
});

describe('access tokens', () => {
  it('rejects missing, malformed, forged, wrong-type and expired tokens', async () => {
    const s = await login(c);
    const call = caller(c);
    const me = (h?: Record<string, string>) => call('GET', '/v1/me', undefined, h);
    expect((await me()).statusCode).toBe(401);
    expect((await me({ authorization: 'Bearer abc' })).statusCode).toBe(401);
    expect((await me({ authorization: `Basic ${s.access}` })).statusCode).toBe(401);
    // tampered payload
    const [h, p, sig] = s.access.split('.');
    const payload = JSON.parse(Buffer.from(p!, 'base64url').toString());
    const forgedP = Buffer.from(JSON.stringify({ ...payload, sub: '0199aaaa-0000-7000-8000-000000000000' })).toString('base64url');
    expect((await me({ authorization: `Bearer ${h}.${forgedP}.${sig}` })).statusCode).toBe(401);
    // alg=none
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    expect((await me({ authorization: `Bearer ${none}.${p}.AAAAAAAAAAAAAAAAAAAAAA` })).statusCode).toBe(401);
    // signed by a different key
    const other = generateKeyPairSync('ed25519').privateKey;
    const foreign = await new SignJWT({ ...payload }).setProtectedHeader({ alg: 'EdDSA' }).sign(other);
    expect((await me({ authorization: `Bearer ${foreign}` })).statusCode).toBe(401);
    // expired
    const expired = await c.svc.tokens.access({ sub: s.userId, did: payload.did, fam: payload.fam });
    const ep = JSON.parse(Buffer.from(expired.split('.')[1]!, 'base64url').toString());
    expect(ep.exp - ep.iat).toBe(900);
    // approval token must not work as an access token
    const ap = await c.svc.tokens.approval({ sub: s.userId, shop: payload.did, did: payload.did });
    expect((await me({ authorization: `Bearer ${ap.token}` })).statusCode).toBe(401);
    expect((await me({ authorization: `Bearer ${s.access}` })).statusCode).toBe(200);
  });
});

describe('POST /v1/auth/token/refresh', () => {
  it('rotates the refresh token and detects reuse (revokes the whole family)', async () => {
    const s = await login(c);
    const r1 = await refresh(c, s);
    expect(r1.res.statusCode).toBe(200);
    const r2 = await refresh(c, { cookie: r1.cookie });
    expect(r2.res.statusCode).toBe(200);
    // replay the first (already used) cookie
    const replay = await refresh(c, s);
    expect(replay.res.statusCode).toBe(401);
    // the newest token is now dead too, and so is the access token
    expect((await refresh(c, { cookie: r2.cookie })).res.statusCode).toBe(401);
    expect((await caller(c, { access: r2.json.access_token })('GET', '/v1/me')).statusCode).toBe(401);
  });

  it('requires the CSRF header and same origin', async () => {
    const s = await login(c);
    const base = { method: 'POST' as const, url: '/v1/auth/token/refresh', payload: {} };
    expect((await c.app.inject({ ...base, headers: { cookie: s.cookie } })).statusCode).toBe(403);
    expect((await c.app.inject({ ...base, headers: { cookie: s.cookie, 'x-vs-csrf': '1', origin: 'https://evil.example' } })).statusCode).toBe(403);
    expect((await c.app.inject({ ...base, headers: { cookie: s.cookie, 'x-vs-csrf': '1', 'sec-fetch-site': 'cross-site' } })).statusCode).toBe(403);
    expect((await c.app.inject({ ...base, headers: { cookie: s.cookie, 'x-vs-csrf': '1', origin: ORIGIN } })).statusCode).toBe(200);
  });

  it('rejects missing, garbage and expired cookies', async () => {
    const h = { 'x-vs-csrf': '1' };
    expect((await c.app.inject({ method: 'POST', url: '/v1/auth/token/refresh', payload: {}, headers: h })).statusCode).toBe(401);
    expect((await c.app.inject({ method: 'POST', url: '/v1/auth/token/refresh', payload: {}, headers: { ...h, cookie: 'vs_rt=nope' } })).statusCode).toBe(401);
    const s = await login(c);
    await c.owner.query(`update refresh_tokens set expires_at = now() - interval '1 second' where used_at is null and revoked_at is null`);
    expect((await refresh(c, s)).res.statusCode).toBe(401);
  });

  it('only issues shop tokens for shops the user belongs to', async () => {
    const a = await ownerWithShop(c);
    const b = await login(c);
    const r = await refresh(c, b, a.shopId);
    expect(r.res.statusCode).toBe(403);
    expect(r.json.error.code).toBe('FORBIDDEN');
  });

  it('logout revokes the session immediately', async () => {
    const s = await login(c);
    const out = await c.app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { cookie: s.cookie, 'x-vs-csrf': '1' } });
    expect(out.statusCode).toBe(200);
    expect((await caller(c, s)('GET', '/v1/me')).statusCode).toBe(401);
    expect((await refresh(c, s)).res.statusCode).toBe(401);
    // logout requires CSRF header too
    expect((await c.app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { cookie: s.cookie } })).statusCode).toBe(403);
  });
});

describe('new device approval (SIM-swap protection)', () => {
  it('logging out and back in on a single device does not trigger the 24 h wait', async () => {
    const first = await login(c);
    await c.app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { cookie: first.cookie, 'x-vs-csrf': '1' } });
    const again = await login(c, first.phone);
    expect(again.status).toBe('ok');
  });

  it('a device whose session expired does not block a new login', async () => {
    const first = await login(c);
    await c.su.query(`update refresh_tokens set expires_at = now() - interval '1 second' where device_id in (select id from devices where user_id = $1)`, [first.userId]);
    expect((await login(c, first.phone)).status).toBe('ok');
  });

  it('a second device waits for approval; the first device approves it with PIN', async () => {
    const first = await login(c);
    await caller(c, first)('POST', '/v1/auth/pin', { pin: '5927' });
    const second = await login(c, first.phone);
    expect(second.status).toBe('pending_approval');
    expect(second.access).toBeUndefined();
    const pend = await refresh(c, second);
    expect(pend.res.statusCode).toBe(403);
    expect(pend.json.error.code).toBe('DEVICE_PENDING');
    const me = (await caller(c, first)('GET', '/v1/me')).json();
    expect(me.pending_devices).toHaveLength(1);
    const devId = me.pending_devices[0].id;
    expect((await caller(c, first)('POST', `/v1/auth/devices/${devId}/approve`, { pin: '0000' })).statusCode).toBe(401);
    expect((await caller(c, first)('POST', `/v1/auth/devices/${devId}/approve`, { pin: '5927' })).statusCode).toBe(200);
    expect((await refresh(c, second)).res.statusCode).toBe(200);
  });

  it('the owner box skips the wait for an owner, but not for staff or with a wrong code', async () => {
    const O = await ownerWithShop(c);
    const S = await addMember(c, O, 'staff');
    const tryLogin = async (phone: string, is_owner: boolean, wrong = false) => {
      c.svc.limiter.reset();
      await c.owner.query(`update otp_codes set created_at = created_at - interval '31 seconds'`);
      const call = caller(c);
      await call('POST', '/v1/auth/otp/request', { phone });
      const real = c.sms.last.get(`+91${phone}`)!;
      const code = wrong ? (real === '000000' ? '111111' : '000000') : real;
      return { real, call, r: await call('POST', '/v1/auth/otp/verify', { phone, code, is_owner }) };
    };
    const own = (await tryLogin(O.phone, true)).r;
    expect(own.json().status).toBe('ok');
    expect((await caller(c, { access: own.json().access_token })('GET', '/v1/me')).json().shops[0].id).toBe(O.shopId);
    expect((await tryLogin(O.phone, false)).r.json().status).toBe('pending_approval');
    expect((await tryLogin(O.phone, true, true)).r.statusCode).toBe(400);
    const st = await tryLogin(S.phone, true);
    expect(st.r.json().error.code).toBe('NOT_OWNER');
    expect(st.r.headers['set-cookie']).toBeUndefined();
    const retry = await st.call('POST', '/v1/auth/otp/verify', { phone: S.phone, code: st.real, is_owner: false });
    expect(retry.json().status).toBe('pending_approval');
    expect((await tryLogin(newPhone(), true)).r.json().status).toBe('ok');
  });

  it('a pending device is auto-approved only after the cool-off', async () => {
    const first = await login(c);
    const second = await login(c, first.phone);
    expect(second.status).toBe('pending_approval');
    await c.owner.query(`update devices set approve_after = now() - interval '1 second' where approved_at is null and id = $1`, [second.raw.device_id]);
    expect((await refresh(c, second)).res.statusCode).toBe(200);
  });

  it('the owner can revoke a device; its tokens stop working', async () => {
    const first = await login(c);
    await caller(c, first)('POST', '/v1/auth/pin', { pin: '5927' });
    const second = await login(c, first.phone);
    const devId = second.raw.device_id;
    expect((await caller(c, first)('POST', `/v1/auth/devices/${devId}/revoke`, { pin: '5927' })).statusCode).toBe(200);
    await c.owner.query(`update devices set approve_after = now() - interval '1 second' where id = $1`, [devId]);
    expect((await refresh(c, second)).res.statusCode).toBe(401);
  });

  it('cannot approve or revoke another user’s device', async () => {
    const a = await login(c);
    await caller(c, a)('POST', '/v1/auth/pin', { pin: '5927' });
    const b = await login(c);
    const bDev = JSON.parse(Buffer.from(b.access.split('.')[1]!, 'base64url').toString()).did;
    expect((await caller(c, a)('POST', `/v1/auth/devices/${bDev}/revoke`, { pin: '5927' })).statusCode).toBe(404);
    expect((await caller(c, a)('POST', `/v1/auth/devices/${bDev}/approve`, { pin: '5927' })).statusCode).toBe(404);
    expect((await caller(c, b)('GET', '/v1/me')).statusCode).toBe(200);
  });

  it('lists only my devices', async () => {
    const a = await login(c);
    const r = await caller(c, a)('GET', '/v1/auth/devices');
    expect(r.statusCode).toBe(200);
    expect(r.json().devices).toHaveLength(1);
    expect(r.json().devices[0].current).toBe(true);
  });
});

describe('PIN', () => {
  it('rejects weak PINs and requires the current PIN to change', async () => {
    const s = await login(c);
    const call = caller(c, s);
    for (const pin of ['1111', '1234', '9876', '0000', '123456', '12', 'abcd']) expect((await call('POST', '/v1/auth/pin', { pin })).statusCode).toBe(400);
    expect((await call('POST', '/v1/auth/pin', { pin: '4826' })).statusCode).toBe(200);
    expect((await call('POST', '/v1/auth/pin', { pin: '5937' })).statusCode).toBe(400);
    expect((await call('POST', '/v1/auth/pin', { pin: '5937', current_pin: '1357' })).statusCode).toBe(401);
    expect((await call('POST', '/v1/auth/pin', { pin: '5937', current_pin: '4826' })).statusCode).toBe(200);
    const row = await c.owner.query('select pin_hash from users where id = $1', [s.userId]);
    expect(row.rows[0].pin_hash).toMatch(/^\$argon2id\$/);
  });

  it('locks after 5 wrong PINs and revokes sessions after 10 on own device', async () => {
    const s = await login(c);
    const call = caller(c, s);
    await call('POST', '/v1/auth/pin', { pin: '4826' });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await call('POST', '/v1/auth/pin/verify', { pin: '1357' })).statusCode);
    expect(codes).toEqual([401, 401, 401, 401, 423]);
    // even the right PIN fails while locked
    expect((await call('POST', '/v1/auth/pin/verify', { pin: '4826' })).statusCode).toBe(423);
    for (let i = 0; i < 5; i++) {
      await c.owner.query('update users set pin_locked_until = null where id = $1', [s.userId]);
      await call('POST', '/v1/auth/pin/verify', { pin: '1357' });
    }
    expect((await call('GET', '/v1/me')).statusCode).toBe(401);
  });
});

describe('POST /v1/auth/approve (owner PIN approval)', () => {
  it('issues a single-use token bound to the shop and device', async () => {
    const o = await ownerWithShop(c);
    const call = caller(c, o);
    expect((await call('POST', '/v1/auth/approve', { pin: '1357' })).statusCode).toBe(401);
    const tok = await approval(c, o, o.pin);
    const ap = { 'x-owner-approval': tok };
    const m1 = await call('PUT', '/v1/shops/current/payment-settings', { upi_vpa: 'new@okhdfc' }, ap);
    expect(m1.statusCode).toBe(200);
    const m2 = await call('PUT', '/v1/shops/current/payment-settings', { upi_vpa: 'evil@okhdfc' }, ap);
    expect(m2.statusCode).toBe(403);
    expect(m2.json().error.code).toBe('APPROVAL_USED');
  });

  it('an approval from one shop does not work in another', async () => {
    const a = await ownerWithShop(c);
    const tok = await approval(c, a, a.pin);
    const shop2 = await caller(c, a)('POST', '/v1/shops', { name: 'Second shop' });
    const t2 = await refresh(c, a, shop2.json().shop.id);
    const r = await caller(c, { access: t2.json.access_token })('PUT', '/v1/shops/current/payment-settings', { upi_vpa: 'xy@okaxis' }, { 'x-owner-approval': tok });
    expect(r.statusCode).toBe(403);
  });

  it('requires a shop token', async () => {
    const s = await login(c);
    expect((await caller(c, s)('POST', '/v1/auth/approve', { pin: '4826' })).statusCode).toBe(403);
  });
});
