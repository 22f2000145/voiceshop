import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runRetention } from '../src/jobs';
import { addMember, approval, caller, cashBill, makeCustomer, makeItem, ownerWithShop, refresh, setupApp, uuid, type Ctx } from './helpers';

let c: Ctx;
let O: Awaited<ReturnType<typeof ownerWithShop>>;
let M: Awaited<ReturnType<typeof addMember>>;
let S: Awaited<ReturnType<typeof addMember>>;
let X: Awaited<ReturnType<typeof ownerWithShop>>;

beforeAll(async () => {
  c = await setupApp();
  O = await ownerWithShop(c, { settings: { round_off: false } });
  M = await addMember(c, O, 'manager');
  S = await addMember(c, O, 'staff');
  X = await ownerWithShop(c);
});
afterAll(async () => c.close());
beforeEach(() => c.svc.limiter.reset());

const as = (s: any) => caller(c, s);
const stockOf = async (id: string) => (await as(O)('GET', `/v1/items/${id}`)).json().item.stock_milli;

describe('POST /v1/bills', () => {
  it('server computes totals, snapshots price/cost, reduces stock, numbers invoices per device', async () => {
    const atta = await makeItem(as(O), { name: 'Atta loose', unit: 'kg', price_paise: 4000, cost_paise: 3400, opening_stock_milli: 25000 });
    const maggi = await makeItem(as(O), { name: 'Maggi', price_paise: 1400, cost_paise: 1150 });
    const r = await as(S)('POST', '/v1/bills', {
      client_id: uuid(),
      lines: [{ item_id: atta.id, qty_milli: 2500 }, { item_id: maggi.id, qty_milli: 3000 }],
      payments: [{ mode: 'cash', amount_paise: 14200, tendered_paise: 20000 }],
    });
    expect(r.statusCode).toBe(201);
    const { bill, change_due_paise } = r.json();
    expect(bill.total_paise).toBe(2.5 * 4000 + 3 * 1400);
    expect(change_due_paise).toBe(5800);
    expect(bill.invoice_no).toMatch(/^[A-Z]\d\/\d\d-\d\d\/\d{6}$/);
    expect(bill.lines[0].unit_cost_paise).toBeUndefined(); // staff never sees cost
    expect(await stockOf(atta.id)).toBe(22500);
    // price change later does not change the old bill
    await as(O)('PATCH', `/v1/items/${atta.id}`, { price_paise: 4500 });
    const again = (await as(O)('GET', `/v1/bills/${bill.id}`)).json().bill;
    expect(again.lines[0].unit_price_paise).toBe(4000);
    expect(again.lines[0].unit_cost_paise).toBe(3400);
    const second = (await as(S)('POST', '/v1/bills', cashBill([{ id: maggi.id }], 1400))).json().bill;
    const n1 = Number(bill.invoice_no.slice(-6)), n2 = Number(second.invoice_no.slice(-6));
    expect(n2).toBe(n1 + 1);
    const ownerBill = (await as(O)('POST', '/v1/bills', cashBill([{ id: maggi.id }], 1400))).json().bill;
    expect(ownerBill.invoice_no.slice(0, 2)).not.toBe(bill.invoice_no.slice(0, 2));
  });

  it('rejects totals the client made up, and payments that do not add up', async () => {
    const it1 = await makeItem(as(O), { price_paise: 1000 });
    const r = await as(S)('POST', '/v1/bills', cashBill([{ id: it1.id }], 1));
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('PAYMENT_MISMATCH');
    const r2 = await as(S)('POST', '/v1/bills', { ...cashBill([{ id: it1.id }], 1000), total_paise: 1 });
    expect(r2.statusCode).toBe(400);
    const split = await as(S)('POST', '/v1/bills', { ...cashBill([{ id: it1.id, qty: 3000 }], 0), payments: [{ mode: 'cash', amount_paise: 1000 }, { mode: 'upi', amount_paise: 2000 }] });
    expect(split.statusCode).toBe(201);
  });

  it('custom price needs permission; staff need the owner PIN', async () => {
    const it1 = await makeItem(as(O), { price_paise: 6000 });
    const body = () => cashBill([{ id: it1.id, price: 100 }], 100);
    const r = await as(S)('POST', '/v1/bills', body());
    expect(r.json().error.code).toBe('OWNER_APPROVAL_REQUIRED');
    const ok = await as(S)('POST', '/v1/bills', body(), { 'x-owner-approval': await approval(c, S, O.pin) });
    expect(ok.statusCode).toBe(201);
    expect((await as(M)('POST', '/v1/bills', body())).statusCode).toBe(201);
    const audit = (await as(O)('GET', '/v1/audit')).json().entries.find((e: any) => e.action === 'bill.create' && e.after.custom_price && e.approved_by === O.userId);
    expect(audit).toBeTruthy();
  });

  it('discount above the shop limit needs approval', async () => {
    const it1 = await makeItem(as(O), { price_paise: 100000 });
    const small = await as(S)('POST', '/v1/bills', cashBill([{ id: it1.id }], 95000, { discount_paise: 5000 }));
    expect(small.statusCode).toBe(201);
    const big = await as(S)('POST', '/v1/bills', cashBill([{ id: it1.id }], 90000, { discount_paise: 10000 }));
    expect(big.json().error.code).toBe('OWNER_APPROVAL_REQUIRED');
    const line = await as(S)('POST', '/v1/bills', { ...cashBill([{ id: it1.id }], 80000), lines: [{ item_id: it1.id, qty_milli: 1000, line_discount_paise: 20000 }] });
    expect(line.json().error.code).toBe('OWNER_APPROVAL_REQUIRED');
    expect((await as(S)('POST', '/v1/bills', cashBill([{ id: it1.id }], -1, { discount_paise: 200000 }))).statusCode).toBe(400);
  });

  it('validates lines: unknown/archived/other-shop items, fractional pieces, empty and huge bills', async () => {
    const mine = await makeItem(as(O));
    const theirs = await makeItem(as(X));
    expect((await as(O)('POST', '/v1/bills', cashBill([{ id: theirs.id }], 1000))).json().error.code).toBe('UNKNOWN_ITEM');
    expect((await as(O)('POST', '/v1/bills', cashBill([{ id: uuid() }], 1000))).json().error.code).toBe('UNKNOWN_ITEM');
    expect((await as(O)('POST', '/v1/bills', cashBill([{ id: mine.id, qty: 1500 }], 1500))).json().error.code).toBe('WHOLE_PIECES');
    expect((await as(O)('POST', '/v1/bills', { client_id: uuid(), lines: [], payments: [{ mode: 'cash', amount_paise: 1 }] })).statusCode).toBe(400);
    expect((await as(O)('POST', '/v1/bills', cashBill(Array(201).fill({ id: mine.id }), 201000))).statusCode).toBe(400);
    expect((await as(O)('POST', '/v1/bills', cashBill([{ id: mine.id, qty: 0 }], 0))).statusCode).toBe(400);
    expect((await as(O)('POST', '/v1/bills', cashBill([{ id: mine.id, qty: -1000 }], 1000))).statusCode).toBe(400);
    const free = await makeItem(as(O), { price_paise: 0 });
    expect((await as(O)('POST', '/v1/bills', cashBill([{ id: free.id }], 1))).json().error.code).toBe('BILL_ZERO');
    await as(O)('POST', `/v1/items/${mine.id}/archive`);
    expect((await as(O)('POST', '/v1/bills', cashBill([{ id: mine.id }], 1000))).json().error.code).toBe('UNKNOWN_ITEM');
  });

  it('is idempotent: retries return the same bill; a different body with the same id is refused', async () => {
    const it1 = await makeItem(as(O));
    const body = cashBill([{ id: it1.id }], 1000);
    const [a, b] = await Promise.all([as(S)('POST', '/v1/bills', body), as(S)('POST', '/v1/bills', body)]);
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(a.json().bill.id).toBe(b.json().bill.id);
    expect(await stockOf(it1.id)).toBe(49000);
    const mis = await as(S)('POST', '/v1/bills', { ...body, lines: [{ item_id: it1.id, qty_milli: 2000 }], payments: [{ mode: 'cash', amount_paise: 2000 }] });
    expect(mis.statusCode).toBe(409);
    // another user in the same shop replaying my id gets a mismatch, never my stored result
    expect((await as(O)('POST', '/v1/bills', body)).statusCode).toBe(409);
    // the same client_id in another shop is independent
    const xi = await makeItem(as(X));
    expect((await as(X)('POST', '/v1/bills', { ...body, lines: [{ item_id: xi.id, qty_milli: 1000 }] })).statusCode).toBe(201);
  });

  it('concurrent bills get unique, gap-free invoice numbers', async () => {
    const it1 = await makeItem(as(O), { opening_stock_milli: 100000 });
    const rs = await Promise.all(Array.from({ length: 12 }, () => as(M)('POST', '/v1/bills', cashBill([{ id: it1.id }], 1000))));
    const nos = rs.map((r) => r.json().bill.invoice_no).sort();
    expect(new Set(nos).size).toBe(12);
    const nums = nos.map((n) => Number(n.slice(-6)));
    expect(nums[11]! - nums[0]!).toBe(11);
  });

  it('negative stock is allowed but flags the item for a count', async () => {
    const it1 = await makeItem(as(O), { opening_stock_milli: 1000 });
    expect((await as(S)('POST', '/v1/bills', cashBill([{ id: it1.id, qty: 3000 }], 3000))).statusCode).toBe(201);
    const item = (await as(O)('GET', `/v1/items/${it1.id}`)).json().item;
    expect(item).toMatchObject({ stock_milli: -2000, needs_count: true });
    const upd = (await as(O)('GET', '/v1/stock/update')).json();
    expect(upd.needs_count.some((i: any) => i.id === it1.id)).toBe(true);
    expect(upd.out_of_stock.some((i: any) => i.id === it1.id)).toBe(true);
  });

  it('round-off follows the shop setting, not the client', async () => {
    const o = await ownerWithShop(c, { settings: { round_off: true } });
    const it1 = await makeItem(as(o), { price_paise: 1049 });
    const r = await as(o)('POST', '/v1/bills', cashBill([{ id: it1.id }], 1000));
    expect(r.statusCode).toBe(201);
    expect(r.json().bill).toMatchObject({ subtotal_paise: 1049, round_off_paise: -49, total_paise: 1000 });
  });
});

describe('udhaar on bills', () => {
  it('records the debit, enforces the credit limit, and override needs the owner PIN', async () => {
    const cu = await makeCustomer(as(O), { credit_limit_paise: 200000 });
    const it1 = await makeItem(as(O), { price_paise: 150000, opening_stock_milli: 10000 });
    const credit = (amount: number, extra = {}) => ({ ...cashBill([{ id: it1.id }], amount), customer_id: cu.id, payments: [{ mode: 'credit', amount_paise: amount }], ...extra });
    const r1 = await as(S)('POST', '/v1/bills', credit(150000));
    expect(r1.statusCode).toBe(201);
    expect(r1.json()).toMatchObject({ customer_old_balance_paise: 0, customer_balance_paise: 150000 });
    const r2 = await as(S)('POST', '/v1/bills', credit(150000));
    expect(r2.statusCode).toBe(409);
    expect(r2.json().error).toMatchObject({ code: 'CREDIT_LIMIT', balance_paise: 150000, limit_paise: 200000 });
    const r3 = await as(S)('POST', '/v1/bills', credit(150000, { override_credit_limit: true }));
    expect(r3.json().error.code).toBe('OWNER_APPROVAL_REQUIRED');
    const r4 = await as(S)('POST', '/v1/bills', credit(150000, { override_credit_limit: true }), { 'x-owner-approval': await approval(c, S, O.pin) });
    expect(r4.statusCode).toBe(201);
    expect(r4.json().customer_balance_paise).toBe(300000);
  });

  it('needs a customer, and the customer must be in this shop', async () => {
    const it1 = await makeItem(as(O));
    expect((await as(O)('POST', '/v1/bills', { ...cashBill([{ id: it1.id }], 1000), payments: [{ mode: 'credit', amount_paise: 1000 }] })).json().error.code).toBe('CUSTOMER_REQUIRED');
    const xc = await makeCustomer(as(X));
    expect((await as(O)('POST', '/v1/bills', { ...cashBill([{ id: it1.id }], 1000), customer_id: xc.id, payments: [{ mode: 'credit', amount_paise: 1000 }] })).json().error.code).toBe('UNKNOWN_CUSTOMER');
  });
});

describe('UPI confirmation', () => {
  it('UPI starts pending; staff confirm it once', async () => {
    const it1 = await makeItem(as(O));
    const b = (await as(S)('POST', '/v1/bills', { ...cashBill([{ id: it1.id }], 1000), payments: [{ mode: 'upi', amount_paise: 1000 }] })).json().bill;
    expect(b.payments[0].status).toBe('pending');
    const pend = (await as(S)('GET', '/v1/payments/pending')).json().payments;
    expect(pend.some((p: any) => p.id === b.payments[0].id)).toBe(true);
    expect((await as(S)('POST', `/v1/payments/${b.payments[0].id}/confirm`, { status: 'confirmed', upi_ref: 'UPI123456' })).statusCode).toBe(200);
    expect((await as(S)('POST', `/v1/payments/${b.payments[0].id}/confirm`, { status: 'failed' })).statusCode).toBe(409);
    expect((await as(X)('POST', `/v1/payments/${b.payments[0].id}/confirm`, { status: 'confirmed' })).statusCode).toBe(404);
    expect((await as(S)('POST', `/v1/payments/${b.payments[0].id}/confirm`, { status: 'refunded' })).statusCode).toBe(400);
  });
});

describe('returns and voids', () => {
  it('returns: proportional refund, stock back, cannot return more than sold, needs PIN for staff', async () => {
    const it1 = await makeItem(as(O), { price_paise: 1000, opening_stock_milli: 10000 });
    const b = (await as(M)('POST', '/v1/bills', cashBill([{ id: it1.id, qty: 3000 }], 2900, { discount_paise: 100 }))).json().bill;
    const line = b.lines[0];
    expect((await as(S)('POST', `/v1/bills/${b.id}/returns`, { client_id: uuid(), lines: [{ bill_line_id: line.id, qty_milli: 1000 }], refund_mode: 'cash' })).json().error.code).toBe('OWNER_APPROVAL_REQUIRED');
    const r1 = await as(M)('POST', `/v1/bills/${b.id}/returns`, { client_id: uuid(), lines: [{ bill_line_id: line.id, qty_milli: 1000 }], refund_mode: 'cash' });
    expect(r1.statusCode).toBe(201);
    expect(r1.json().refund_paise).toBe(966);
    expect(r1.json().credit_note.invoice_no).toMatch(/^[A-Z]\dC\//);
    expect(await stockOf(it1.id)).toBe(8000);
    const tooMuch = await as(M)('POST', `/v1/bills/${b.id}/returns`, { client_id: uuid(), lines: [{ bill_line_id: line.id, qty_milli: 3000 }], refund_mode: 'cash' });
    expect(tooMuch.json().error.code).toBe('RETURN_TOO_MUCH');
    // the same line twice in one request cannot sneak past the limit
    const dupLine = await as(M)('POST', `/v1/bills/${b.id}/returns`, { client_id: uuid(), lines: [{ bill_line_id: line.id, qty_milli: 2000 }, { bill_line_id: line.id, qty_milli: 1000 }], refund_mode: 'cash' });
    expect(dupLine.json().error.code).toBe('RETURN_TOO_MUCH');
    const rest = await as(M)('POST', `/v1/bills/${b.id}/returns`, { client_id: uuid(), lines: [{ bill_line_id: line.id, qty_milli: 2000 }], refund_mode: 'upi' });
    expect(rest.json().refund_paise).toBe(2900 - 966); // total refunds equal what was paid
    expect((await as(M)('POST', `/v1/bills/${b.id}/returns`, { client_id: uuid(), lines: [{ bill_line_id: line.id, qty_milli: 1000 }], refund_mode: 'cash' })).json().error.code).toBe('RETURN_TOO_MUCH');
    expect((await as(M)('POST', `/v1/bills/${b.id}/void`, { reason: 'mistake' }, { 'x-owner-approval': await approval(c, M, O.pin) })).json().error.code).toBe('HAS_RETURNS');
  });

  it('return to khata reduces udhaar; refusing credit refund on a bill with no customer', async () => {
    const cu = await makeCustomer(as(O));
    const it1 = await makeItem(as(O), { price_paise: 5000 });
    const b = (await as(O)('POST', '/v1/bills', { ...cashBill([{ id: it1.id, qty: 2000 }], 10000), customer_id: cu.id, payments: [{ mode: 'credit', amount_paise: 10000 }] })).json().bill;
    const r = await as(O)('POST', `/v1/bills/${b.id}/returns`, { client_id: uuid(), lines: [{ bill_line_id: b.lines[0].id, qty_milli: 1000 }], refund_mode: 'credit' });
    expect(r.statusCode).toBe(201);
    expect((await as(O)('GET', `/v1/customers/${cu.id}`)).json().customer.balance_paise).toBe(5000);
    const b2 = (await as(O)('POST', '/v1/bills', cashBill([{ id: it1.id }], 5000))).json().bill;
    expect((await as(O)('POST', `/v1/bills/${b2.id}/returns`, { client_id: uuid(), lines: [{ bill_line_id: b2.lines[0].id, qty_milli: 1000 }], refund_mode: 'credit' })).json().error.code).toBe('CUSTOMER_REQUIRED');
    // lines from another bill are rejected
    expect((await as(O)('POST', `/v1/bills/${b2.id}/returns`, { client_id: uuid(), lines: [{ bill_line_id: b.lines[0].id, qty_milli: 1000 }], refund_mode: 'cash' })).json().error.code).toBe('UNKNOWN_LINE');
  });

  it('void: owner PIN + reason, reverses stock and udhaar, never twice; staff never', async () => {
    const cu = await makeCustomer(as(O));
    const it1 = await makeItem(as(O), { price_paise: 2000, opening_stock_milli: 5000 });
    const b = (await as(S)('POST', '/v1/bills', { ...cashBill([{ id: it1.id, qty: 2000 }], 4000), customer_id: cu.id, payments: [{ mode: 'credit', amount_paise: 4000 }] })).json().bill;
    expect((await as(O)('POST', `/v1/bills/${b.id}/void`, { reason: 'mistake' })).json().error.code).toBe('OWNER_APPROVAL_REQUIRED');
    // spec 3.2: staff can never void, even with the owner's PIN; managers can with it
    expect((await as(S)('POST', `/v1/bills/${b.id}/void`, { reason: 'mistake' }, { 'x-owner-approval': await approval(c, S, O.pin) })).statusCode).toBe(403);
    expect((await as(M)('POST', `/v1/bills/${b.id}/void`, { reason: 'mistake' })).json().error.code).toBe('OWNER_APPROVAL_REQUIRED');
    expect((await as(M)('POST', `/v1/bills/${b.id}/void`, { reason: 'mistake' }, { 'x-owner-approval': await approval(c, M, O.pin) })).statusCode).toBe(200);
    expect(await stockOf(it1.id)).toBe(5000);
    expect((await as(O)('GET', `/v1/customers/${cu.id}`)).json().customer.balance_paise).toBe(0);
    const again = await as(O)('POST', `/v1/bills/${b.id}/void`, { reason: 'again' }, { 'x-owner-approval': await approval(c, O, O.pin) });
    expect(again.json().error.code).toBe('ALREADY_VOID');
    expect((await as(O)('POST', `/v1/bills/${b.id}/void`, { reason: 'x' }, { 'x-owner-approval': await approval(c, O, O.pin) })).statusCode).toBe(400);
    expect((await as(X)('POST', `/v1/bills/${b.id}/void`, { reason: 'cross shop' }, { 'x-owner-approval': await approval(c, X, X.pin) })).statusCode).toBe(404);
    const audit = (await as(O)('GET', '/v1/audit')).json().entries.find((e: any) => e.action === 'bill.void' && e.entity_id === b.id);
    expect(audit).toMatchObject({ approved_by: O.userId, actor_id: M.userId });
  });

  it('another shop cannot read my bills', async () => {
    const it1 = await makeItem(as(O));
    const b = (await as(O)('POST', '/v1/bills', cashBill([{ id: it1.id }], 1000))).json().bill;
    expect((await as(X)('GET', `/v1/bills/${b.id}`)).statusCode).toBe(404);
    expect((await as(X)('GET', '/v1/bills')).json().bills.find((x: any) => x.id === b.id)).toBeUndefined();
    expect((await as(X)('POST', `/v1/bills/${b.id}/returns`, { client_id: uuid(), lines: [{ bill_line_id: b.lines[0].id, qty_milli: 1000 }], refund_mode: 'cash' }, { 'x-owner-approval': await approval(c, X, X.pin) })).statusCode).toBe(404);
  });
});

describe('stock', () => {
  it('stock in updates stock and weighted average cost; staff can do it but not see cost', async () => {
    const it1 = await makeItem(as(O), { price_paise: 1000, cost_paise: 800, opening_stock_milli: 10000 });
    const r = await as(S)('POST', '/v1/stock/in', { client_id: uuid(), lines: [{ item_id: it1.id, qty_milli: 10000, unit_cost_paise: 900 }] });
    expect(r.statusCode).toBe(201);
    expect(r.json().total_paise).toBeUndefined();
    const item = (await as(O)('GET', `/v1/items/${it1.id}`)).json().item;
    expect(item).toMatchObject({ stock_milli: 20000, cost_paise: 850 });
    expect((await as(S)('POST', '/v1/stock/in', { client_id: uuid(), lines: [{ item_id: it1.id, qty_milli: 1500 }] })).json().error.code).toBe('WHOLE_PIECES');
    const xi = await makeItem(as(X));
    expect((await as(O)('POST', '/v1/stock/in', { client_id: uuid(), lines: [{ item_id: xi.id, qty_milli: 1000 }] })).json().error.code).toBe('UNKNOWN_ITEM');
  });

  it('adjustments: staff need PIN; count adjust sets stock to the counted amount', async () => {
    const it1 = await makeItem(as(O), { opening_stock_milli: 12000 });
    const dmg = { client_id: uuid(), item_id: it1.id, reason: 'damage', qty_milli: 3000 };
    expect((await as(S)('POST', '/v1/stock/adjust', dmg)).json().error.code).toBe('OWNER_APPROVAL_REQUIRED');
    expect((await as(M)('POST', '/v1/stock/adjust', dmg)).json()).toMatchObject({ delta_milli: -3000, stock_milli: 9000 });
    const cnt = await as(O)('POST', '/v1/stock/adjust', { client_id: uuid(), item_id: it1.id, reason: 'count_adjust', counted_milli: 7000 });
    expect(cnt.json()).toMatchObject({ delta_milli: -2000, stock_milli: 7000 });
    expect((await as(O)('POST', '/v1/stock/adjust', { client_id: uuid(), item_id: it1.id, reason: 'count_adjust', qty_milli: 1000 })).statusCode).toBe(400);
    expect((await as(O)('POST', '/v1/stock/adjust', { client_id: uuid(), item_id: it1.id, reason: 'theft' })).statusCode).toBe(400);
    expect((await as(O)('POST', '/v1/stock/adjust', { client_id: uuid(), item_id: it1.id, reason: 'gift', qty_milli: 1000 })).statusCode).toBe(400);
  });
});

describe('expenses', () => {
  it('everyone can add; staff see only their own', async () => {
    expect((await as(S)('POST', '/v1/expenses', { client_id: uuid(), category: 'tea_snacks', amount_paise: 4000 })).statusCode).toBe(201);
    expect((await as(O)('POST', '/v1/expenses', { client_id: uuid(), category: 'electricity', amount_paise: 120000, note: 'bijli' })).statusCode).toBe(201);
    const mine = (await as(S)('GET', '/v1/expenses')).json().expenses;
    expect(mine.every((e: any) => e.user_id === S.userId)).toBe(true);
    const all = (await as(O)('GET', '/v1/expenses')).json().expenses;
    expect(all.length).toBeGreaterThan(mine.length);
    expect((await as(S)('POST', '/v1/expenses', { client_id: uuid(), category: 'bribe', amount_paise: 1 })).statusCode).toBe(400);
    expect((await as(S)('POST', '/v1/expenses', { client_id: uuid(), category: 'rent', amount_paise: 1, mode: 'credit' })).statusCode).toBe(400);
  });
});

describe('reports', () => {
  it('owner sees sales, profit and udhaar; staff only today’s bill count', async () => {
    const r = await as(O)('GET', '/v1/reports/summary?period=today');
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(j.bills).toBeGreaterThan(0);
    expect(j.profit).toBeDefined();
    expect(j.top_by_value.length).toBeGreaterThan(0);
    expect(j.by_hour).toHaveLength(24);
    expect(j.net_sales_paise).toBe(j.gross_sales_paise - j.returns_paise);
    const s = (await as(S)('GET', '/v1/reports/summary?period=today')).json();
    expect(Object.keys(s).sort()).toEqual(['bills', 'from', 'period', 'to']);
    expect((await as(S)('GET', '/v1/reports/summary?period=30d')).statusCode).toBe(403);
    expect((await as(O)('GET', '/v1/reports/summary?period=custom&from=2026-01-01&to=2028-12-31')).statusCode).toBe(400);
    expect((await as(O)('GET', '/v1/reports/summary?period=forever')).statusCode).toBe(400);
    for (const p of ['yesterday', '7d', '30d', 'this_week', 'last_week', 'this_month', 'last_month', 'fy']) expect((await as(M)('GET', `/v1/reports/summary?period=${p}`)).statusCode).toBe(200);
  });

  it('reports never include another shop’s numbers', async () => {
    const fresh = await ownerWithShop(c);
    const j = (await as(fresh)('GET', '/v1/reports/summary?period=today')).json();
    expect(j).toMatchObject({ bills: 0, gross_sales_paise: 0, udhaar_outstanding_paise: 0 });
  });
});

describe('audit and exports', () => {
  it('audit log: owner and manager yes, staff no', async () => {
    expect((await as(S)('GET', '/v1/audit')).statusCode).toBe(403);
    expect((await as(M)('GET', '/v1/audit')).statusCode).toBe(200);
    const v = (await as(O)('GET', '/v1/audit/verify')).json();
    expect(v.ok).toBe(true);
  });

  it('CSV export: owner + PIN only, formula injection neutralised', async () => {
    await as(O)('POST', '/v1/customers', { name: '=HYPERLINK("http://evil")' });
    expect((await as(O)('GET', '/v1/exports/customers')).json().error.code).toBe('OWNER_APPROVAL_REQUIRED');
    expect((await as(M)('GET', '/v1/exports/customers', undefined, { 'x-owner-approval': await approval(c, M, O.pin) })).statusCode).toBe(403);
    const r = await as(O)('GET', '/v1/exports/customers', undefined, { 'x-owner-approval': await approval(c, O, O.pin) });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/csv');
    expect(r.body).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect((await as(O)('GET', '/v1/exports/users', undefined, { 'x-owner-approval': await approval(c, O, O.pin) })).statusCode).toBe(400);
    for (const e of ['items', 'bills', 'bill_lines', 'payments', 'ledger', 'expenses', 'stock_movements'])
      expect((await as(O)('GET', `/v1/exports/${e}`, undefined, { 'x-owner-approval': await approval(c, O, O.pin) })).statusCode).toBe(200);
  });
});

describe('account deletion', () => {
  it('owner + PIN; waiting period; can cancel; job erases personal data but keeps bills', async () => {
    const o = await ownerWithShop(c);
    const it1 = await makeItem(as(o));
    const cu = await makeCustomer(as(o), { phone: '9811122233' });
    await as(o)('POST', '/v1/bills', cashBill([{ id: it1.id }], 1000, { customer_id: cu.id }));
    expect((await as(o)('POST', '/v1/privacy/delete-account')).json().error.code).toBe('OWNER_APPROVAL_REQUIRED');
    const r = await as(o)('POST', '/v1/privacy/delete-account', undefined, { 'x-owner-approval': await approval(c, o, o.pin) });
    expect(r.statusCode).toBe(202);
    expect(new Date(r.json().erase_after).getTime()).toBeGreaterThan(Date.now() + 6 * 86400_000);
    expect((await as(o)('DELETE', '/v1/privacy/delete-account')).statusCode).toBe(200);
    await as(o)('POST', '/v1/privacy/delete-account', undefined, { 'x-owner-approval': await approval(c, o, o.pin) });
    await c.su.query(`update data_requests set erase_after = now() - interval '1 minute' where shop_id = $1 and status = 'received'`, [o.shopId]);
    const res = await runRetention(c.db.jobs, c.svc.cipher);
    expect(res.erased).toBeGreaterThanOrEqual(1);
    expect((await as(o)('GET', '/v1/me')).statusCode).toBe(401);
    const left = await c.su.query('select count(*)::int n from bills where shop_id = $1', [o.shopId]);
    expect(left.rows[0].n).toBe(1);
    const cust = await c.su.query('select name, phone_enc from customers where id = $1', [cu.id]);
    expect(cust.rows[0]).toEqual({ name: 'Deleted customer', phone_enc: null });
    expect((await refresh(c, o)).res.statusCode).toBe(401);
  });

  it('staff and managers cannot request deletion', async () => {
    expect((await as(M)('POST', '/v1/privacy/delete-account', undefined, { 'x-owner-approval': await approval(c, M, O.pin) })).statusCode).toBe(403);
    expect((await as(S)('DELETE', '/v1/privacy/delete-account')).statusCode).toBe(403);
  });
});
