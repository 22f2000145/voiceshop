import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AiError } from '../src/lib/ai';
import { addMember, caller, ownerWithShop, setupApp, uuid, type Ctx } from './helpers';

let c: Ctx;
let O: Awaited<ReturnType<typeof ownerWithShop>>;
let S: Awaited<ReturnType<typeof addMember>>;
let X: Awaited<ReturnType<typeof ownerWithShop>>;
let reply: any;
beforeAll(async () => {
  c = await setupApp();
  c.svc.ai = { json: async () => { if (reply instanceof Error) throw reply; return reply; } } as any;
  O = await ownerWithShop(c, { start: 'example' });
  S = await addMember(c, O, 'staff');
  X = await ownerWithShop(c);
  await caller(c, O)('PATCH', '/v1/shops/current', { settings: { ai_enabled: true } });
});
afterAll(async () => c.close());
beforeEach(() => c.svc.limiter.reset());

let n = 0;
const photo = (size = 200) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size, ++n)]).toString('base64');
const upload = async (who: any = O, image = photo()) => caller(c, who)('POST', '/v1/supplier-bills', { image });
const item = async (name: string) => (await caller(c, O)('GET', '/v1/items')).json().items.find((i: any) => i.name === name);
const body = (o: any = {}) => ({ client_id: uuid(), supplier_name: 'Gupta Traders', bill_no: `B${++n}`, bill_date: '2026-11-20', total_paise: 205000, paid_paise: 100000, add_stock: false, lines: [], ...o });

describe('wholesaler bills', () => {
  it('stores the photo first; the same photo is not stored twice; bad files are refused', async () => {
    const img = photo(900_000);
    const a = await upload(O, img);
    expect(a.statusCode).toBe(201);
    expect((await upload(O, img)).json()).toEqual({ id: a.json().id, status: 'draft', already: true });
    expect((await caller(c, O)('GET', `/v1/supplier-bills/${a.json().id}/image`)).json().image).toBe(img);
    expect((await upload(O, Buffer.alloc(300, 65).toString('base64'))).statusCode).toBe(400);
  });

  it('staff and other shops cannot see, read, save or delete', async () => {
    const { id } = (await upload()).json();
    for (const who of [S, X]) {
      const want = who === S ? 403 : 404;
      const call = caller(c, who);
      expect((await call('GET', `/v1/supplier-bills/${id}`)).statusCode).toBe(want);
      expect((await call('GET', `/v1/supplier-bills/${id}/image`)).statusCode).toBe(want);
      expect((await call('POST', `/v1/supplier-bills/${id}/save`, body())).statusCode).toBe(want);
      expect((await call('POST', `/v1/supplier-bills/${id}/paid`, { paid_paise: 1 })).statusCode).toBe(want);
      expect((await call('DELETE', `/v1/supplier-bills/${id}`)).statusCode).toBe(want);
      expect((await call('POST', `/v1/ai/supplier-bills/${id}/read`, {})).statusCode).not.toBe(200);
    }
    expect((await upload(S)).statusCode).toBe(403);
    expect((await caller(c, X)('GET', '/v1/supplier-bills')).json().bills).toEqual([]);
  });

  it('AI reading is cleaned, matched, kept on the draft, and changes nothing else', async () => {
    const { id } = (await upload()).json();
    const before = await item('Cheeni');
    reply = { supplier: 'Gupta <b>Traders', bill_no: '114', date: '20/11/2026', total_rupees: 2050, lines: [{ name: 'Cheeni', qty: 50, unit: 'kg', total_rupees: 2050 }, { name: 'Zzqx', qty: -1, unit: 'box', total_rupees: null }] };
    const r = (await caller(c, O)('POST', `/v1/ai/supplier-bills/${id}/read`, {})).json().read;
    expect(r).toMatchObject({ supplier_name: 'Gupta b Traders', bill_no: '114', bill_date: null, total_paise: 205000 });
    expect(r.lines[0]).toMatchObject({ item_id: before.id, qty_milli: 50000, total_paise: 205000 });
    expect(r.lines[1]).toMatchObject({ item_id: null, qty_milli: null, total_paise: null });
    expect((await caller(c, O)('GET', `/v1/supplier-bills/${id}`)).json().bill).toMatchObject({ status: 'draft', read: r });
    expect((await item('Cheeni')).stock_milli).toBe(before.stock_milli);
    reply = new AiError('busy');
    expect((await caller(c, O)('POST', `/v1/ai/supplier-bills/${id}/read`, {})).statusCode).toBe(503);
    expect((await caller(c, O)('GET', `/v1/supplier-bills/${id}/image`)).statusCode).toBe(200); // photo is safe
  });

  it('saving adds stock and cost once, even when retried or saved twice', async () => {
    const { id } = (await upload()).json();
    const before = await item('Cheeni');
    const b = body({ add_stock: true, lines: [{ text: 'Sugar M30', qty_text: '50 kg', total_paise: 205000, item_id: before.id, qty_milli: 50000 }, { text: 'Bhada', qty_text: null, total_paise: 5000, item_id: null, qty_milli: null }] });
    const call = caller(c, O);
    expect((await call('POST', `/v1/supplier-bills/${id}/save`, b)).json()).toEqual({ ok: true, stock_added: true });
    expect((await call('POST', `/v1/supplier-bills/${id}/save`, b)).json()).toEqual({ ok: true, stock_added: true });
    expect((await call('POST', `/v1/supplier-bills/${id}/save`, { ...b, client_id: uuid() })).json().error.code).toBe('ALREADY_SAVED');
    const after = await item('Cheeni');
    expect(after.stock_milli).toBe(before.stock_milli + 50000);
    const mv = (await call('GET', `/v1/items/${before.id}/movements`)).json().movements[0];
    expect(mv).toMatchObject({ delta_milli: 50000, reason: 'purchase', unit_cost_paise: 4100 });
    expect((await call('GET', `/v1/supplier-bills/${id}`)).json().bill).toMatchObject({ status: 'saved', bill_date: '2026-11-20', stock_added: true, lines: b.lines });
  });

  it('two saves at the same moment add stock once', async () => {
    const { id } = (await upload()).json();
    const m = await item('Maggi');
    const b = () => body({ bill_no: null, add_stock: true, lines: [{ text: 'Maggi', qty_text: null, total_paise: null, item_id: m.id, qty_milli: 10000 }] });
    const rs = await Promise.all([1, 2, 3].map(() => caller(c, O)('POST', `/v1/supplier-bills/${id}/save`, b())));
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409, 409]);
    expect((await item('Maggi')).stock_milli).toBe(m.stock_milli + 10000);
  });

  it('a failed save leaves the draft and stock untouched', async () => {
    const { id } = (await upload()).json();
    const m = await item('Maggi');
    const call = caller(c, O);
    const bad = [
      body({ add_stock: true, lines: [{ text: 'Maggi', total_paise: 1, item_id: m.id, qty_milli: 1000 }, { text: 'x', total_paise: 1, item_id: uuid(), qty_milli: 1000 }] }),
      body({ add_stock: true, lines: [{ text: 'Maggi', total_paise: 1, item_id: m.id, qty_milli: 500 }] }),
      body({ add_stock: true }), body({ paid_paise: 999999999 }), body({ bill_date: '2999-01-01' }), body({ total_paise: 0 }), body({ extra: 1 }),
    ];
    for (const b of bad) expect((await call('POST', `/v1/supplier-bills/${id}/save`, b)).statusCode).toBe(400);
    expect((await item('Maggi')).stock_milli).toBe(m.stock_milli);
    expect((await call('GET', `/v1/supplier-bills/${id}`)).json().bill.status).toBe('draft');
  });

  it('warns on the same supplier and bill number, unless confirmed', async () => {
    const call = caller(c, O);
    const [a, b] = [(await upload()).json().id, (await upload()).json().id];
    await call('POST', `/v1/supplier-bills/${a}/save`, body({ bill_no: 'DUP-1' }));
    expect((await call('POST', `/v1/supplier-bills/${b}/save`, body({ supplier_name: 'GUPTA traders', bill_no: 'dup-1' }))).json().error.code).toBe('DUPLICATE_BILL');
    expect((await call('POST', `/v1/supplier-bills/${b}/save`, body({ bill_no: 'dup-1', allow_duplicate: true }))).statusCode).toBe(200);
  });

  it('search, amount owed, payment, report; purchases never reduce profit', async () => {
    const Y = await ownerWithShop(c);
    const call = caller(c, Y);
    const { id } = (await upload(Y)).json();
    const p0 = (await call('GET', '/v1/reports/summary?period=today')).json();
    const t = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    await call('POST', `/v1/supplier-bills/${id}/save`, body({ bill_date: t, lines: [{ text: 'Basmati 100%', total_paise: 205000, item_id: null, qty_milli: null }] }));
    for (const [q, k] of [['gupta', 1], ['basmati', 1], ['100%', 1], ['%25%25zz', 0]] as const)
      expect((await call('GET', `/v1/supplier-bills?q=${encodeURIComponent(q)}`)).json().bills.length).toBe(k);
    expect((await call('GET', '/v1/supplier-bills')).json().due).toEqual([{ supplier_name: 'Gupta Traders', due_paise: 105000 }]);
    const r = (await call('GET', '/v1/reports/summary?period=today')).json();
    expect(r).toMatchObject({ purchases_paise: 205000, supplier_due_paise: 105000 });
    expect(r.profit).toEqual(p0.profit);
    expect((await call('GET', '/v1/reports/summary?period=yesterday')).json().purchases_paise).toBe(0);
    expect((await call('POST', `/v1/supplier-bills/${id}/paid`, { paid_paise: 205001 })).statusCode).toBe(400);
    expect((await call('POST', `/v1/supplier-bills/${id}/paid`, { paid_paise: 205000 })).statusCode).toBe(200);
    expect((await call('GET', '/v1/supplier-bills')).json().due).toEqual([]);
    expect((await call('GET', '/v1/audit/verify')).json().ok).toBe(true);
  });

  it('drafts can be thrown away; saved bills cannot be deleted or rewritten, even in the database', async () => {
    const call = caller(c, O);
    const d = (await upload()).json().id;
    expect((await call('DELETE', `/v1/supplier-bills/${d}`)).statusCode).toBe(200);
    expect((await call('GET', `/v1/supplier-bills/${d}/image`)).statusCode).toBe(404);
    const s = (await upload()).json().id;
    await call('POST', `/v1/supplier-bills/${s}/save`, body());
    expect((await call('DELETE', `/v1/supplier-bills/${s}`)).statusCode).toBe(409);
    await expect(c.su.query('delete from supplier_bills where id = $1', [s])).rejects.toThrow(/cannot be deleted/);
    await expect(c.su.query('update supplier_bills set total_paise = 1, paid_paise = 0 where id = $1', [s])).rejects.toThrow(/cannot be changed/);
  });
});
