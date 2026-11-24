import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { HttpAi } from '../src/lib/ai';
import { candidates } from '../src/routes/ai';
import { addMember, caller, ownerWithShop, setupApp, type Ctx } from './helpers';

let c: Ctx;
let O: Awaited<ReturnType<typeof ownerWithShop>>;
let M: Awaited<ReturnType<typeof addMember>>;
let S: Awaited<ReturnType<typeof addMember>>;
let server: Server;
let base = '';
let status = 200;
let reply: unknown;
let seen: any[] = [];

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let b = '';
    for await (const x of req) b += x;
    seen.push({ auth: req.headers.authorization, url: req.url, body: JSON.parse(b) });
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: typeof reply === 'string' ? reply : JSON.stringify(reply) } }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  c = await setupApp();
  c.svc.ai = new HttpAi({ base, model: 'm', key: 'secret-key-123' });
  O = await ownerWithShop(c, { start: 'example' });
  M = await addMember(c, O, 'manager');
  S = await addMember(c, O, 'staff');
});
afterAll(async () => { server.close(); await c.close(); });
beforeEach(() => c.svc.limiter.reset());
afterEach(() => { status = 200; seen = []; });

describe('AI help', () => {
  it('is off by default; only the owner can switch it on; other settings saves keep it on', async () => {
    const call = caller(c, O);
    expect((await call('POST', '/v1/ai/voice', { text: 'x' })).json().error.code).toBe('AI_OFF');
    expect(seen.length).toBe(0);
    expect((await caller(c, M)('PATCH', '/v1/shops/current', { settings: { ai_enabled: true } })).statusCode).toBe(403);
    expect((await call('PATCH', '/v1/shops/current', { settings: { ai_enabled: true, round_off: false } })).statusCode).toBe(200);
    const r = await caller(c, M)('PATCH', '/v1/shops/current', { settings: { speak_replies: false } });
    expect(r.json().shop.settings).toMatchObject({ ai_enabled: true, round_off: false, speak_replies: false });
    expect((await call('GET', '/v1/ai/status')).json()).toEqual({ configured: true, enabled: true });
  });

  it('voice: maps numbers to my items, never uses invented ones, masks long numbers, sends no prices or customers', async () => {
    const all = (await caller(c, O)('GET', '/v1/items')).json().items;
    reply = { items: [{ said: 'gehun <b>', number: 1, qty: 2.5, unit: 'kg' }, { said: 'x', number: 999, qty: 1, unit: null }, { said: 'y', number: 2, qty: -1, unit: null }, { said: 'z', number: null, qty: 1, unit: null }] };
    const r = await caller(c, S)('POST', '/v1/ai/voice', { text: 'dhai kilo wo peesa hua gehun 98765 43210' });
    expect(r.statusCode).toBe(200);
    const got = r.json().items;
    expect(got).toHaveLength(4); // nothing is dropped: the shopkeeper decides
    expect(got[0]).toMatchObject({ said: 'gehun b', qty: { milli: 2500, unit: 'kg' } });
    expect([got[1].item_id, got[3].item_id, got[2].qty]).toEqual([null, null, null]);
    expect(all.map((i: any) => i.id)).toContain(got[0].item_id);
    expect(seen[0].auth).toBe('Bearer secret-key-123');
    expect(seen[0].url).toBe('/v1/chat/completions');
    const sent = JSON.stringify(seen[0].body);
    expect(sent).not.toMatch(/Sharma|43210|price|paise/);
    expect(seen[0].body.response_format.json_schema.schema).toMatchObject({ additionalProperties: false, required: ['items'] });
  });

  it('ask: returns only a known report; staff cannot ask', async () => {
    reply = { topic: 'top_items', period: 'this_week' };
    expect((await caller(c, O)('POST', '/v1/ai/ask', { question: 'is hafte kya bika' })).json()).toEqual(reply);
    expect((await caller(c, S)('POST', '/v1/ai/ask', { question: 'munafa' })).statusCode).toBe(403);
  });

  it('provider errors, bad JSON and wrong shapes become one clean 503', async () => {
    const call = caller(c, O);
    for (const [s, r] of [[429, {}], [500, {}], [200, 'not json'], [200, { topic: 'drop table', period: 'today' }]] as const) {
      status = s;
      reply = r;
      const res = await call('POST', '/v1/ai/ask', { question: 'bikri' });
      expect(res.statusCode).toBe(503);
      expect(res.body).not.toMatch(/secret-key|127\.0|drop table/);
    }
  });

  it('is rate limited, and reports when no key is set', async () => {
    reply = { topic: 'sales', period: 'today' };
    const call = caller(c, O);
    for (let i = 0; i < 10; i++) expect((await call('POST', '/v1/ai/ask', { question: 'x' })).statusCode).toBe(200);
    expect((await call('POST', '/v1/ai/ask', { question: 'x' })).statusCode).toBe(429);
    c.svc.limiter.reset();
    const ai = c.svc.ai;
    c.svc.ai = null;
    expect((await call('POST', '/v1/ai/ask', { question: 'x' })).json().error.code).toBe('AI_NOT_CONFIGURED');
    c.svc.ai = ai;
    const k = 'k'.repeat(44);
    expect(() => loadConfig({ DATABASE_URL: 'x', FIELD_KEY: k, PHONE_PEPPER: k, OTP_PEPPER: k, JWT_PRIVATE_KEY: k, AI_PROVIDER: 'groq' })).toThrow('AI_API_KEY');
  });

  it('large shops send only likely items', () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ id: String(i), name: `Cheez${String.fromCharCode(97 + (i % 26))}${i}`, aliases: [] as string[] }));
    many.push({ id: 'm', name: 'Maggi', aliases: [] });
    const r = candidates('bhaiya ek magi dena', many);
    expect(r.length).toBeLessThanOrEqual(60);
    expect(r[0]!.id).toBe('m');
  });
});
