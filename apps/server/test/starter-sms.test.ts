import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { STARTER_ITEMS } from '@voiceshop/core';
import { loadConfig } from '../src/config';
import { GchatSms, signWebhook, WebhookSms } from '../src/lib/sms';
import { addMember, caller, newPhone, ownerWithShop, setupApp, type Ctx } from './helpers';

describe('starter catalogue', () => {
  let c: Ctx;
  let O: Awaited<ReturnType<typeof ownerWithShop>>;
  beforeAll(async () => {
    c = await setupApp();
    O = await ownerWithShop(c);
  });
  afterAll(async () => c.close());
  beforeEach(() => c.svc.limiter.reset());
  const IMPORT = '/v1/catalogue/starter/import';

  it('lists one shop type and rejects unknown types', async () => {
    const r = await caller(c, O)('GET', '/v1/catalogue/starter?shop_type=medical');
    expect(r.statusCode).toBe(200);
    expect(r.json().items.length).toBeGreaterThan(20);
    expect(r.json().items.every((i: any) => i.shop_type === 'medical' && !i.already_added)).toBe(true);
    expect((await caller(c, O)('GET', '/v1/catalogue/starter?shop_type=bank')).statusCode).toBe(400);
    expect((await caller(c)('GET', '/v1/catalogue/starter?shop_type=kirana')).statusCode).toBe(401);
  });

  it('imports with names, packs and my price; a second import skips and keeps my price', async () => {
    const call = caller(c, O);
    const r = await call('POST', IMPORT, { items: [{ key: 'kirana:maggi', price_paise: 1500 }, { key: 'kirana:cheeni', price_paise: 4700 }] });
    expect(r.json()).toEqual({ added: 2, skipped: [] });
    const again = await call('POST', IMPORT, { items: [{ key: 'kirana:maggi', price_paise: 9900 }] });
    expect(again.json()).toEqual({ added: 0, skipped: ['Maggi'] });
    const maggi = (await call('GET', '/v1/items')).json().items.find((i: any) => i.name === 'Maggi');
    expect(maggi).toMatchObject({ price_paise: 1500, unit: 'pcs', stock_milli: 0, mrp_paise: null, units: [{ name: 'peti', factor_milli: 48000 }] });
    expect(maggi.aliases.every((a: any) => a.source === 'catalogue')).toBe(true);
    const list = (await call('GET', '/v1/catalogue/starter?shop_type=kirana')).json().items;
    expect(list.filter((i: any) => i.already_added).map((i: any) => i.name).sort()).toEqual(['Cheeni', 'Maggi']);
  });

  it('an item the shop already has gains kg / litre, keeps its own sizes and price', async () => {
    const X = await ownerWithShop(c);
    const call = caller(c, X);
    await call('POST', '/v1/items', { name: 'Sarson Tel', unit: 'l', price_paise: 17000, units: [{ name: 'kg', factor_milli: 1050 }] });
    await call('POST', '/v1/items', { name: 'Doodh', unit: 'l', price_paise: 6000 });
    expect((await call('POST', IMPORT, { items: [{ key: 'kirana:badam', price_paise: 90000 }] })).json()).toEqual({ added: 1, skipped: [] });
    const items = (await call('GET', '/v1/items')).json().items;
    const get = (n: string) => items.find((i: any) => i.name === n);
    expect(get('Sarson Tel')).toMatchObject({ price_paise: 17000, units: [{ name: 'kg', factor_milli: 1050 }, { name: 'packet', factor_milli: 1000 }] });
    expect(get('Doodh').units).toEqual([{ name: 'kg', factor_milli: 970 }, { name: 'packet', factor_milli: 500 }]);
  });

  it('spots the same thing under another spelling, and gives it kg / litre', async () => {
    const X = await ownerWithShop(c);
    const call = caller(c, X);
    for (const [name, unit] of [['Aataa', 'kg'], ['Doodh', 'l'], ['Sarason Tel', 'l'], ['Sirph', 'kg']]) await call('POST', '/v1/items', { name, unit, price_paise: 4200 });
    const list = (await call('GET', '/v1/catalogue/starter?shop_type=kirana')).json().items;
    expect(Object.fromEntries(list.filter((i: any) => i.similar_to).map((i: any) => [i.name, i.similar_to]))).toEqual({ 'Atta loose': 'Aataa', 'Sarson Tel': 'Sarason Tel', 'Detergent Powder': 'Sirph' });
    const all = list.filter((i: any) => !i.already_added && !i.similar_to);
    const r = (await call('POST', IMPORT, { items: all.map((i: any) => ({ key: i.key, price_paise: i.price_paise })) })).json();
    expect(r).toEqual({ added: all.length, skipped: [] });
    expect(all.length).toBeGreaterThan(160);
    const items = (await call('GET', '/v1/items')).json().items;
    expect(items.length).toBe(all.length + 4);
    expect(items.find((i: any) => i.name === 'Sarason Tel')).toMatchObject({ price_paise: 4200, units: [{ name: 'kg' }, { name: 'packet' }] });
  });

  it('an unknown key imports nothing; bad prices and extra fields are rejected', async () => {
    const call = caller(c, O);
    expect((await call('POST', IMPORT, { items: [{ key: 'kirana:rajma', price_paise: 100 }, { key: 'kirana:nope', price_paise: 100 }] })).statusCode).toBe(400);
    expect((await call('GET', '/v1/items')).json().items.some((i: any) => i.name === 'Rajma')).toBe(false);
    expect((await call('POST', IMPORT, { items: [{ key: 'kirana:rajma', price_paise: 0 }] })).statusCode).toBe(400);
    expect((await call('POST', IMPORT, { items: [{ key: 'kirana:rajma', price_paise: 1, name: 'x' }] })).statusCode).toBe(400);
  });

  it('staff cannot import; the whole list imports for every type in an empty shop', async () => {
    const S = await addMember(c, O, 'staff');
    expect((await caller(c, S)('POST', IMPORT, { items: [{ key: 'kirana:rajma', price_paise: 100 }] })).statusCode).toBe(403);
    for (const t of ['kirana', 'medical', 'hardware', 'stationery']) {
      const X = await ownerWithShop(c);
      const all = STARTER_ITEMS.filter((i) => i.shop_type === t).map((i) => ({ key: i.key, price_paise: i.price_paise }));
      const r = await caller(c, X)('POST', IMPORT, { items: all });
      expect(r.json()).toEqual({ added: all.length, skipped: [] });
    }
  });
});

describe('SMS webhook', () => {
  const secret = 's'.repeat(32);
  let server: Server;
  let url: string;
  let status = 200;
  let hang = false;
  let got: Array<{ body: string; sig: string }> = [];
  beforeAll(async () => {
    server = createServer(async (req, res) => {
      let body = '';
      for await (const x of req) body += x;
      got.push({ body, sig: String(req.headers['x-voiceshop-signature']) });
      if (!hang) res.writeHead(status, status === 302 ? { location: '/elsewhere' } : {}).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/otp`;
  });
  afterAll(() => { server.closeAllConnections(); server.close(); });
  afterEach(() => { status = 200; hang = false; got = []; });

  it('POSTs a signed OTP', async () => {
    await new WebhookSms(url, secret).sendOtp('+919876543210', '123456');
    expect(JSON.parse(got[0]!.body)).toMatchObject({ event: 'otp', to: '+919876543210', code: '123456' });
    const t = Number(/^t=(\d+),/.exec(got[0]!.sig)![1]);
    expect(Math.abs(Date.now() / 1000 - t)).toBeLessThan(5);
    expect(got[0]!.sig).toBe(signWebhook(secret, got[0]!.body, t));
    expect(got[0]!.sig).not.toBe(signWebhook('x'.repeat(32), got[0]!.body, t));
  });

  it('fails once, without leaking details, on error status, redirect or timeout', async () => {
    for (const s of [500, 302]) {
      status = s;
      const e = await new WebhookSms(url, secret).sendOtp('+919876543210', '123456').catch((x) => x);
      expect(e).toBeInstanceOf(Error);
      expect(String(e) + JSON.stringify(e)).not.toMatch(/987654|123456|127\.0/);
    }
    expect(got.length).toBe(2);
    hang = true;
    await expect(new WebhookSms(url, secret, 100).sendOtp('+919876543210', '123456')).rejects.toThrow('unreachable');
  });

  it('Google Chat: posts the code with the registered number; testing only', async () => {
    await new GchatSms(url).sendOtp('+919876543210', '123456');
    expect(JSON.parse(got[0]!.body)).toEqual({ text: 'VoiceShop test login code for +919876543210: *123456*' });
    status = 403;
    await expect(new GchatSms(url).sendOtp('+919876543210', '123456')).rejects.toThrow('403');
    const k = 'k'.repeat(44);
    const base = { DATABASE_URL: 'x', FIELD_KEY: k, PHONE_PEPPER: k, OTP_PEPPER: k, JWT_PRIVATE_KEY: k, SMS_PROVIDER: 'gchat', PUBLIC_ORIGIN: 'https://a.example' };
    const u = 'https://chat.googleapis.com/v1/spaces/A/messages?key=k&token=t';
    expect(() => loadConfig(base)).toThrow('GCHAT_WEBHOOK_URL');
    expect(() => loadConfig({ ...base, GCHAT_WEBHOOK_URL: 'https://evil.example/' })).toThrow('GCHAT_WEBHOOK_URL');
    expect(loadConfig({ ...base, GCHAT_WEBHOOK_URL: u }).SMS_PROVIDER).toBe('gchat');
    expect(() => loadConfig({ ...base, GCHAT_WEBHOOK_URL: u, NODE_ENV: 'production' })).toThrow('real provider');
  });

  it('login works end to end, and a broken webhook gives 503', async () => {
    const c = await setupApp({ SMS_PROVIDER: 'webhook', SMS_WEBHOOK_URL: url, SMS_WEBHOOK_SECRET: secret });
    try {
      const call = caller(c);
      const phone = newPhone();
      expect((await call('POST', '/v1/auth/otp/request', { phone })).statusCode).toBe(200);
      const v = await call('POST', '/v1/auth/otp/verify', { phone, code: JSON.parse(got[0]!.body).code, device_label: 't' });
      expect(v.statusCode).toBe(200);
      status = 500;
      const bad = await call('POST', '/v1/auth/otp/request', { phone: newPhone() });
      expect(bad.statusCode).toBe(503);
      expect(bad.json().error.code).toBe('SMS_UNAVAILABLE');
    } finally {
      await c.close();
    }
  });

  it('config needs url and secret, and https in production', () => {
    const k = 'k'.repeat(44);
    const base = { DATABASE_URL: 'x', FIELD_KEY: k, PHONE_PEPPER: k, OTP_PEPPER: k, JWT_PRIVATE_KEY: k, SMS_PROVIDER: 'webhook', PUBLIC_ORIGIN: 'https://a.example' };
    expect(() => loadConfig(base)).toThrow('SMS_WEBHOOK_URL');
    expect(() => loadConfig({ ...base, SMS_WEBHOOK_URL: url, SMS_WEBHOOK_SECRET: 'short' })).toThrow('SMS_WEBHOOK_SECRET');
    const full = { ...base, SMS_WEBHOOK_URL: url, SMS_WEBHOOK_SECRET: secret };
    expect(() => loadConfig({ ...full, NODE_ENV: 'production' })).toThrow('https');
    expect(loadConfig({ ...full, NODE_ENV: 'production', SMS_WEBHOOK_URL: 'https://h.example/otp' }).SMS_PROVIDER).toBe('webhook');
  });
});
