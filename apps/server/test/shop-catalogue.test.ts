import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, approval, caller, login, makeCustomer, makeItem, newPhone, ownerWithShop, refresh, setupApp, uuid, type Ctx } from './helpers';

let c: Ctx;
let O: Awaited<ReturnType<typeof ownerWithShop>>;
let M: Awaited<ReturnType<typeof addMember>>;
let S: Awaited<ReturnType<typeof addMember>>;
let X: Awaited<ReturnType<typeof ownerWithShop>>; // another shop

beforeAll(async () => {
  c = await setupApp();
  O = await ownerWithShop(c, { start: 'example' });
  M = await addMember(c, O, 'manager');
  S = await addMember(c, O, 'staff');
  X = await ownerWithShop(c);
});
afterAll(async () => c.close());
beforeEach(() => c.svc.limiter.reset());

const as = (s: any) => caller(c, s);

describe('GET /v1/me', () => {
  it('returns my shops, role and permissions; masks the phone', async () => {
    const me = (await as(S)('GET', '/v1/me')).json();
    expect(me.current_shop.role).toBe('staff');
    expect(me.current_shop.permissions).toContain('bill.create');
    expect(me.current_shop.permissions).not.toContain('cost.view');
    expect(me.user.phone_masked).toMatch(/^\*{6}\d{4}$/);
    expect(JSON.stringify(me)).not.toContain(S.phone);
  });
  it('needs a token', async () => {
    expect((await caller(c)('GET', '/v1/me')).statusCode).toBe(401);
  });
});

describe('shops', () => {
  it('POST /v1/shops validates input and rejects mass assignment', async () => {
    const s = await login(c);
    const call = as(s);
    expect((await call('POST', '/v1/shops', { name: '' })).statusCode).toBe(400);
    expect((await call('POST', '/v1/shops', { name: 'A', created_by: uuid() })).statusCode).toBe(400);
    expect((await call('POST', '/v1/shops', { name: 'A', upi_vpa: 'not-a-vpa' })).statusCode).toBe(400);
    expect((await call('POST', '/v1/shops', { name: '<img src=x onerror=alert(1)>' })).statusCode).toBe(400);
    expect((await call('POST', '/v1/shops', { name: 'A', settings: { discount_limit_bp: 99999 } })).statusCode).toBe(400);
    expect((await call('POST', '/v1/shops', { name: 'Ok shop' })).statusCode).toBe(200);
  });

  it('limits shops per owner', async () => {
    const s = await login(c);
    const call = as(s);
    for (let i = 0; i < 5; i++) expect((await call('POST', '/v1/shops', { name: `S${i}` })).statusCode).toBe(200);
    expect((await call('POST', '/v1/shops', { name: 'S6' })).statusCode).toBe(409);
  });

  it('GET /v1/shops/current needs a shop token', async () => {
    const s = await login(c);
    expect((await as(s)('GET', '/v1/shops/current')).statusCode).toBe(403);
    expect((await as(S)('GET', '/v1/shops/current')).json().shop.id).toBe(O.shopId);
  });

  it('PATCH /v1/shops/current: owner and manager yes, staff no; UPI cannot be changed here', async () => {
    expect((await as(O)('PATCH', '/v1/shops/current', { name: 'Ramesh Kirana' })).statusCode).toBe(200);
    expect((await as(M)('PATCH', '/v1/shops/current', { bill_footer: 'Dhanyavaad' })).statusCode).toBe(200);
    expect((await as(S)('PATCH', '/v1/shops/current', { name: 'Hacked' })).statusCode).toBe(403);
    expect((await as(O)('PATCH', '/v1/shops/current', { upi_vpa: 'evil@ybl' })).statusCode).toBe(400);
    const r = await as(O)('PATCH', '/v1/shops/current', { settings: { round_off: false } });
    expect(r.json().shop.settings.round_off).toBe(false);
    await as(O)('PATCH', '/v1/shops/current', { settings: { round_off: true } });
  });

  it('PUT /v1/shops/current/payment-settings: owner + PIN only; manager and staff never', async () => {
    expect((await as(O)('PUT', '/v1/shops/current/payment-settings', { upi_vpa: 'ramesh@ybl' })).json().error.code).toBe('OWNER_APPROVAL_REQUIRED');
    const ok = await as(O)('PUT', '/v1/shops/current/payment-settings', { upi_vpa: 'ramesh@ybl' }, { 'x-owner-approval': await approval(c, O, O.pin) });
    expect(ok.statusCode).toBe(200);
    // even with an owner approval typed on their device, a manager/staff cannot change UPI
    const apM = await approval(c, M, O.pin);
    expect((await as(M)('PUT', '/v1/shops/current/payment-settings', { upi_vpa: 'evil@ybl' }, { 'x-owner-approval': apM })).statusCode).toBe(403);
    const apS = await approval(c, S, O.pin);
    expect((await as(S)('PUT', '/v1/shops/current/payment-settings', { upi_vpa: 'evil@ybl' }, { 'x-owner-approval': apS })).statusCode).toBe(403);
    // an approval token from another device does not work
    const apO = await approval(c, O, O.pin);
    expect((await as(S)('PUT', '/v1/shops/current/payment-settings', { upi_vpa: 'evil@ybl' }, { 'x-owner-approval': apO })).statusCode).toBe(403);
    const audit = (await as(O)('GET', '/v1/audit')).json().entries;
    expect(audit.some((e: any) => e.action === 'upi.change')).toBe(true);
  });

  it('staff typing the wrong owner PIN does not lock the owner out of their sessions', async () => {
    const o = await ownerWithShop(c);
    const s = await addMember(c, o, 'staff');
    for (let i = 0; i < 12; i++) {
      await c.owner.query('update users set pin_locked_until = null where id = $1', [o.userId]);
      c.svc.limiter.reset();
      await as(s)('POST', '/v1/auth/approve', { pin: '1357' });
    }
    expect((await as(o)('GET', '/v1/me')).statusCode).toBe(200);
  });

  it('DELETE /v1/shops/current/example-data removes example rows', async () => {
    const o = await ownerWithShop(c, { start: 'example' });
    expect((await as(o)('GET', '/v1/items')).json().items.length).toBe(10);
    const r = await as(o)('DELETE', '/v1/shops/current/example-data');
    expect(r.json()).toEqual({ items_removed: 10, customers_removed: 2 });
    expect((await as(o)('GET', '/v1/items')).json().items.length).toBe(0);
  });
});

describe('members', () => {
  it('only the owner manages staff, and only with PIN', async () => {
    expect((await as(O)('POST', '/v1/members', { phone: newPhone(), role: 'staff' })).statusCode).toBe(403);
    expect((await as(M)('POST', '/v1/members', { phone: newPhone(), role: 'staff' }, { 'x-owner-approval': await approval(c, M, O.pin) })).statusCode).toBe(403);
    expect((await as(O)('POST', '/v1/members', { phone: newPhone(), role: 'owner' }, { 'x-owner-approval': await approval(c, O, O.pin) })).statusCode).toBe(400);
    expect((await as(O)('POST', '/v1/members', { phone: S.phone, role: 'staff' }, { 'x-owner-approval': await approval(c, O, O.pin) })).statusCode).toBe(409);
  });

  it('lists members with masked phones (owner/manager only)', async () => {
    const r = await as(O)('GET', '/v1/members');
    expect(r.json().members).toHaveLength(3);
    expect(JSON.stringify(r.json())).not.toContain(S.phone);
    expect((await as(S)('GET', '/v1/members')).statusCode).toBe(403);
  });

  it('owner can grant a staff permission; owner-only powers cannot be granted', async () => {
    const s = await addMember(c, O, 'staff');
    const ap = () => approval(c, O, O.pin);
    expect((await as(O)('PATCH', `/v1/members/${s.userId}`, { permissions: { 'shop.payment_settings': true } }, { 'x-owner-approval': await ap() })).statusCode).toBe(200);
    const apS = await approval(c, s, O.pin);
    expect((await as(s)('PUT', '/v1/shops/current/payment-settings', { upi_vpa: 'evil@ybl' }, { 'x-owner-approval': apS })).statusCode).toBe(403);
    expect((await as(O)('PATCH', `/v1/members/${s.userId}`, { permissions: { 'not.real': true } }, { 'x-owner-approval': await ap() })).statusCode).toBe(400);
    expect((await as(O)('PATCH', `/v1/members/${O.userId}`, { role: 'staff' }, { 'x-owner-approval': await ap() })).statusCode).toBe(403);
  });

  it('a suspended or removed member loses access at once', async () => {
    const s = await addMember(c, O, 'staff');
    expect((await as(s)('GET', '/v1/items')).statusCode).toBe(200);
    await as(O)('PATCH', `/v1/members/${s.userId}`, { status: 'suspended' }, { 'x-owner-approval': await approval(c, O, O.pin) });
    expect((await as(s)('GET', '/v1/items')).statusCode).toBe(403);
    await as(O)('PATCH', `/v1/members/${s.userId}`, { status: 'active' }, { 'x-owner-approval': await approval(c, O, O.pin) });
    expect((await as(s)('GET', '/v1/items')).statusCode).toBe(200);
    expect((await as(O)('DELETE', `/v1/members/${s.userId}`, undefined, { 'x-owner-approval': await approval(c, O, O.pin) })).statusCode).toBe(200);
    expect((await as(s)('GET', '/v1/items')).statusCode).toBe(403);
    expect((await refresh(c, s, O.shopId)).res.statusCode).toBe(403);
  });

  it('cannot touch members of another shop', async () => {
    const r = await as(X)('DELETE', `/v1/members/${S.userId}`, undefined, { 'x-owner-approval': await approval(c, X, X.pin) });
    expect(r.statusCode).toBe(404);
    expect((await as(S)('GET', '/v1/items')).statusCode).toBe(200);
  });
});

describe('items', () => {
  it('creates items with aliases, units and opening stock; rejects duplicates', async () => {
    const r = await as(O)('POST', '/v1/items', {
      name: 'Kurkure Masala', unit: 'pcs', price_paise: 2000, cost_paise: 1600, aliases: ['kurkure'], units: [{ name: 'box', factor_milli: 30000 }], opening_stock_milli: 30000,
    });
    expect(r.statusCode).toBe(201);
    const it1 = r.json().item;
    expect(it1.stock_milli).toBe(30000);
    expect(it1.aliases.map((a: any) => a.alias)).toEqual(expect.arrayContaining(['kurkure', 'kurkure masala']));
    const dup = await as(O)('POST', '/v1/items', { name: 'kurkure masala', unit: 'pcs', price_paise: 1 });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.existing_id).toBe(it1.id);
  });

  it('validates fields strictly', async () => {
    const bad = [
      { name: 'A', unit: 'box', price_paise: 1 },
      { name: 'A', unit: 'pcs', price_paise: -1 },
      { name: 'A', unit: 'pcs', price_paise: 1.5 },
      { name: 'A', unit: 'pcs', price_paise: 1e12 },
      { name: 'A'.repeat(61), unit: 'pcs', price_paise: 1 },
      { name: 'A', unit: 'pcs', price_paise: 1, shop_id: X.shopId },
      { name: 'A', unit: 'pcs', price_paise: 1, avg_cost_paise: 1 },
      { name: 'A', unit: 'pcs', price_paise: 1, barcode: "1' or 1=1--" },
      { name: 'A', unit: 'pcs', price_paise: 1, aliases: Array(21).fill('x') },
      { name: 'A', unit: 'pcs', price_paise: 1, opening_stock_milli: 1500 },
    ];
    for (const b of bad) expect({ b, s: (await as(O)('POST', '/v1/items', b)).statusCode }).toMatchObject({ s: expect.any(Number) });
    for (const b of bad.slice(0, 9)) expect((await as(O)('POST', '/v1/items', b)).statusCode).toBe(400);
    expect((await as(O)('POST', '/v1/items', bad[9])).statusCode).toBe(400);
  });

  it('staff can add items but never see or set purchase price', async () => {
    const r = await as(S)('POST', '/v1/items', { name: `Staff item ${uuid().slice(0, 4)}`, unit: 'pcs', price_paise: 500 });
    expect(r.statusCode).toBe(201);
    expect(r.json().item.cost_paise).toBeUndefined();
    expect((await as(S)('POST', '/v1/items', { name: 'X1', unit: 'pcs', price_paise: 5, cost_paise: 1 })).statusCode).toBe(403);
    const list = (await as(S)('GET', '/v1/items')).json().items;
    expect(list.every((i: any) => !('cost_paise' in i))).toBe(true);
    const mlist = (await as(M)('GET', '/v1/items')).json().items;
    expect(mlist.some((i: any) => 'cost_paise' in i)).toBe(true);
  });

  it('PATCH: price change needs item.price (staff cannot), keeps history, honours version', async () => {
    const it1 = await makeItem(as(O), { price_paise: 6600 });
    expect((await as(S)('PATCH', `/v1/items/${it1.id}`, { price_paise: 100 })).statusCode).toBe(403);
    const r = await as(M)('PATCH', `/v1/items/${it1.id}`, { price_paise: 6800, expected_version: it1.version });
    expect(r.statusCode).toBe(200);
    expect(r.json().item.price_paise).toBe(6800);
    const stale = await as(O)('PATCH', `/v1/items/${it1.id}`, { price_paise: 7000, expected_version: it1.version });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('VERSION_CONFLICT');
    const d = (await as(O)('GET', `/v1/items/${it1.id}`)).json();
    expect(d.price_history[0]).toMatchObject({ old_paise: 6600, new_paise: 6800 });
    expect((await as(O)('PATCH', `/v1/items/${it1.id}`, { stock_milli: 1 })).statusCode).toBe(400);
  });

  it('archive: owner/manager yes, staff no; archived items vanish from lists', async () => {
    const it1 = await makeItem(as(O));
    expect((await as(S)('POST', `/v1/items/${it1.id}/archive`)).statusCode).toBe(403);
    expect((await as(M)('POST', `/v1/items/${it1.id}/archive`)).statusCode).toBe(200);
    expect((await as(O)('POST', `/v1/items/${it1.id}/archive`)).statusCode).toBe(404);
    expect((await as(O)('GET', '/v1/items')).json().items.find((i: any) => i.id === it1.id)).toBeUndefined();
    expect((await as(O)('GET', '/v1/items?include_archived=true')).json().items.find((i: any) => i.id === it1.id)).toBeTruthy();
  });

  it('aliases: add (learned) and remove', async () => {
    const it1 = await makeItem(as(O));
    const r = await as(S)('POST', `/v1/items/${it1.id}/aliases`, { alias: 'चीनी', source: 'learned' });
    expect(r.statusCode).toBe(201);
    expect(r.json().alias).toBe('cheenee');
    const a = (await as(O)('GET', `/v1/items/${it1.id}`)).json().item.aliases.find((x: any) => x.alias === 'cheenee');
    expect((await as(S)('DELETE', `/v1/items/${it1.id}/aliases/${a.id}`)).statusCode).toBe(403);
    expect((await as(O)('DELETE', `/v1/items/${it1.id}/aliases/${a.id}`)).statusCode).toBe(200);
    expect((await as(O)('DELETE', `/v1/items/${it1.id}/aliases/${a.id}`)).statusCode).toBe(404);
  });

  it('search escapes LIKE wildcards', async () => {
    await makeItem(as(O), { name: 'Hundred percent item' });
    const r = await as(O)('GET', '/v1/items?q=%25');
    expect(r.statusCode).toBe(200);
    expect(r.json().items).toHaveLength(0);
  });

  it('another shop cannot read, edit, archive or alias my items', async () => {
    const it1 = await makeItem(as(O));
    expect((await as(X)('GET', `/v1/items/${it1.id}`)).statusCode).toBe(404);
    expect((await as(X)('PATCH', `/v1/items/${it1.id}`, { price_paise: 1 })).statusCode).toBe(404);
    expect((await as(X)('POST', `/v1/items/${it1.id}/archive`)).statusCode).toBe(404);
    expect((await as(X)('POST', `/v1/items/${it1.id}/aliases`, { alias: 'x' })).statusCode).toBe(404);
    expect((await as(X)('GET', `/v1/items/${it1.id}/movements`)).statusCode).toBe(404);
    expect((await as(X)('GET', '/v1/items')).json().items.find((i: any) => i.id === it1.id)).toBeUndefined();
    expect((await as(O)('GET', `/v1/items/${it1.id}`)).json().item.price_paise).toBe(1000);
  });

  it('movements hide cost from staff', async () => {
    const it1 = await makeItem(as(O), { cost_paise: 800 });
    expect((await as(O)('GET', `/v1/items/${it1.id}/movements`)).json().movements[0].unit_cost_paise).toBe(800);
    expect((await as(S)('GET', `/v1/items/${it1.id}/movements`)).json().movements[0].unit_cost_paise).toBeUndefined();
  });
});

describe('customers', () => {
  it('creates customers; phone is stored encrypted, shown masked to staff and full to owner', async () => {
    const phone = newPhone();
    const r = await as(S)('POST', '/v1/customers', { name: 'Sharma ji', phone, area: 'Gali 3' });
    expect(r.statusCode).toBe(201);
    const cu = r.json().customer;
    expect(cu.phone).toBeUndefined();
    expect(cu.phone_masked).toBe(`******${phone.slice(-4)}`);
    expect((await as(O)('GET', `/v1/customers/${cu.id}`)).json().customer.phone).toBe(`+91${phone}`);
    expect((await as(S)('GET', `/v1/customers/${cu.id}`)).json().customer.phone).toBeUndefined();
    const row = await c.su.query('select phone_enc, phone_hash from customers where id = $1', [cu.id]);
    expect(Buffer.from(row.rows[0].phone_enc).toString('latin1')).not.toContain(phone);
    expect((await as(O)('POST', '/v1/customers', { name: 'Dup', phone })).statusCode).toBe(409);
  });

  it('the same phone in two shops cannot be linked by hash', async () => {
    const phone = newPhone();
    const a = (await as(O)('POST', '/v1/customers', { name: 'A', phone })).json().customer;
    const b = (await as(X)('POST', '/v1/customers', { name: 'B', phone })).json().customer;
    const r = await c.su.query('select phone_hash from customers where id = any($1::uuid[])', [[a.id, b.id]]);
    expect(Buffer.from(r.rows[0].phone_hash).equals(Buffer.from(r.rows[1].phone_hash))).toBe(false);
  });

  it('credit limit: staff cannot set or change it', async () => {
    expect((await as(S)('POST', '/v1/customers', { name: 'Lim', credit_limit_paise: 999999 })).statusCode).toBe(403);
    const cu = await makeCustomer(as(O));
    expect((await as(S)('PATCH', `/v1/customers/${cu.id}`, { credit_limit_paise: 999999 })).statusCode).toBe(403);
    expect((await as(M)('PATCH', `/v1/customers/${cu.id}`, { credit_limit_paise: 300000 })).json().customer.credit_limit_paise).toBe(300000);
    expect((await as(O)('PATCH', `/v1/customers/${cu.id}`, { balance_paise: 0 })).statusCode).toBe(400);
  });

  it('khata payment is idempotent and reduces the balance', async () => {
    const cu = await makeCustomer(as(O));
    const body = { client_id: uuid(), amount_paise: 50000, mode: 'cash' };
    const r1 = await as(S)('POST', `/v1/customers/${cu.id}/payments`, body);
    expect(r1.statusCode).toBe(201);
    expect(r1.json()).toMatchObject({ old_balance_paise: 0, new_balance_paise: -50000 });
    const r2 = await as(S)('POST', `/v1/customers/${cu.id}/payments`, body);
    expect(r2.json()).toEqual(r1.json());
    const r3 = await as(S)('POST', `/v1/customers/${cu.id}/payments`, { ...body, amount_paise: 1 });
    expect(r3.statusCode).toBe(409);
    const led = (await as(O)('GET', `/v1/customers/${cu.id}/ledger`)).json();
    expect(led.entries).toHaveLength(1);
    expect(led.customer.balance_paise).toBe(-50000);
    expect((await as(S)('POST', `/v1/customers/${cu.id}/payments`, { client_id: uuid(), amount_paise: 0, mode: 'cash' })).statusCode).toBe(400);
    expect((await as(S)('POST', `/v1/customers/${cu.id}/payments`, { client_id: uuid(), amount_paise: 100, mode: 'credit' })).statusCode).toBe(400);
  });

  it('opening udhaar can be entered when the customer is created', async () => {
    const r = await as(M)('POST', '/v1/customers', { name: 'Purane Verma ji', opening_balance_paise: 125050 });
    expect(r.statusCode).toBe(201);
    const cu = r.json().customer;
    expect(cu.balance_paise).toBe(125050);
    const led = (await as(O)('GET', `/v1/customers/${cu.id}/ledger`)).json();
    expect(led.entries).toHaveLength(1);
    expect(led.entries[0]).toMatchObject({ kind: 'debit', amount_paise: 125050, is_opening: true, bill_id: null, note: 'Purana baaki (paper khata)' });
    // only once per customer
    const again = await as(O)('POST', `/v1/customers/${cu.id}/opening`, { client_id: uuid(), amount_paise: 100 });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('OPENING_EXISTS');
    const audit = await c.su.query(`select after from audit_log where action = 'customer.create' and entity_id = $1`, [cu.id]);
    expect(audit.rows[0].after.opening_balance_paise).toBe(125050);
  });

  it('opening udhaar for an existing customer: once, idempotent, staff cannot, validated', async () => {
    const cu = await makeCustomer(as(O));
    expect((await as(S)('POST', '/v1/customers', { name: 'Staff opening', opening_balance_paise: 100 })).statusCode).toBe(403);
    expect((await as(S)('POST', `/v1/customers/${cu.id}/opening`, { client_id: uuid(), amount_paise: 100 })).statusCode).toBe(403);
    expect((await as(O)('POST', `/v1/customers/${cu.id}/opening`, { client_id: uuid(), amount_paise: 0 })).statusCode).toBe(400);
    expect((await as(O)('POST', `/v1/customers/${cu.id}/opening`, { client_id: uuid(), amount_paise: -5 })).statusCode).toBe(400);
    // a payment taken before the old balance was typed in is fine
    await as(S)('POST', `/v1/customers/${cu.id}/payments`, { client_id: uuid(), amount_paise: 20000, mode: 'cash' });
    const body = { client_id: uuid(), amount_paise: 70000, note: 'Diwali tak ka' };
    const r1 = await as(O)('POST', `/v1/customers/${cu.id}/opening`, body);
    expect(r1.statusCode).toBe(201);
    expect(r1.json()).toEqual({ old_balance_paise: -20000, new_balance_paise: 50000 });
    expect((await as(O)('POST', `/v1/customers/${cu.id}/opening`, body)).json()).toEqual(r1.json());
    expect((await as(M)('POST', `/v1/customers/${cu.id}/opening`, { client_id: uuid(), amount_paise: 1 })).statusCode).toBe(409);
    const led = (await as(O)('GET', `/v1/customers/${cu.id}/ledger`)).json();
    expect(led.customer.balance_paise).toBe(50000);
    expect(led.entries.filter((e: any) => e.is_opening)).toHaveLength(1);
    expect(led.entries.find((e: any) => e.is_opening).note).toBe('Diwali tak ka');
    // other shops cannot see or touch it
    expect((await as(X)('POST', `/v1/customers/${cu.id}/opening`, { client_id: uuid(), amount_paise: 1 })).statusCode).toBe(404);
  });

  it('database refuses a second opening entry or an opening credit even without the API', async () => {
    const cu = await makeCustomer(as(O));
    await as(O)('POST', `/v1/customers/${cu.id}/opening`, { client_id: uuid(), amount_paise: 500 });
    const row = (await c.su.query('select shop_id, user_id, device_id from customer_ledger where customer_id = $1', [cu.id])).rows[0];
    const ins = (kind: string) => c.su.query(
      `insert into customer_ledger (id, shop_id, customer_id, kind, amount_paise, is_opening, user_id, device_id) values ($1,$2,$3,$4,1,true,$5,$6)`,
      [uuid(), row.shop_id, cu.id, kind, row.user_id, row.device_id]);
    await expect(ins('debit')).rejects.toThrow(/customer_ledger_opening_uq/);
    await expect(ins('credit')).rejects.toThrow(/customer_ledger_opening_plain/);
  });

  it('erase: owner + PIN; personal data removed, ledger kept', async () => {
    const phone = newPhone();
    const cu = (await as(O)('POST', '/v1/customers', { name: 'Gupta aunty', phone })).json().customer;
    await as(O)('POST', `/v1/customers/${cu.id}/payments`, { client_id: uuid(), amount_paise: 100, mode: 'cash' });
    expect((await as(M)('POST', `/v1/customers/${cu.id}/erase`, undefined, { 'x-owner-approval': await approval(c, M, O.pin) })).statusCode).toBe(200);
    const after = (await as(O)('GET', `/v1/customers/${cu.id}`)).json().customer;
    expect(after).toMatchObject({ name: 'Deleted customer', phone: null, anonymised: true });
    expect((await as(O)('GET', `/v1/customers/${cu.id}/ledger`)).json().entries).toHaveLength(1);
    expect((await as(O)('PATCH', `/v1/customers/${cu.id}`, { name: 'Back' })).statusCode).toBe(409);
    const cu2 = await makeCustomer(as(O));
    expect((await as(S)('POST', `/v1/customers/${cu2.id}/erase`, undefined, { 'x-owner-approval': await approval(c, S, O.pin) })).statusCode).toBe(403);
    expect((await as(O)('POST', `/v1/customers/${cu2.id}/erase`)).json().error.code).toBe('OWNER_APPROVAL_REQUIRED');
  });

  it('another shop cannot see or touch my customers', async () => {
    const cu = await makeCustomer(as(O));
    expect((await as(X)('GET', `/v1/customers/${cu.id}`)).statusCode).toBe(404);
    expect((await as(X)('GET', `/v1/customers/${cu.id}/ledger`)).statusCode).toBe(404);
    expect((await as(X)('PATCH', `/v1/customers/${cu.id}`, { name: 'x' })).statusCode).toBe(404);
    expect((await as(X)('POST', `/v1/customers/${cu.id}/payments`, { client_id: uuid(), amount_paise: 100, mode: 'cash' })).statusCode).toBe(404);
    expect((await as(X)('POST', `/v1/customers/${cu.id}/erase`, undefined, { 'x-owner-approval': await approval(c, X, X.pin) })).statusCode).toBe(404);
  });
});
