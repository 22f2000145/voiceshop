import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dailySummaryText, paymentText, qtyText, receiptText, reminderText, waLink } from '../src/lib/whatsapp';
import { addMember, caller, cashBill, makeCustomer, makeItem, newPhone, ownerWithShop, setupApp, uuid, type Ctx } from './helpers';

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
const textOf = (url: string) => decodeURIComponent(new URL(url).searchParams.get('text')!);

describe('message builders', () => {
  it('waLink puts digits-only number in the path and encodes the text', () => {
    expect(waLink('+919876543210', 'a & b\nc')).toBe('https://wa.me/919876543210?text=a%20%26%20b%0Ac');
    expect(waLink(null, 'hi')).toBe('https://wa.me/?text=hi');
  });
  it('qtyText avoids float noise', () => {
    expect(qtyText(2500, 'kg')).toBe('2.5 kg');
    expect(qtyText(250, 'kg')).toBe('250 g');
    expect(qtyText(3000, 'pcs')).toBe('3');
    expect(qtyText(1500, 'l')).toBe('1.5 L');
  });
  it('receipt shows lines, total, payment split, udhaar and void notice; caps very long bills', () => {
    const base = {
      shopName: 'Gupta Store', footer: 'Phir aaiye', customerName: 'Verma', invoiceNo: 'A-25-0001', doc: 'cash_memo', status: 'completed',
      completedAt: new Date('2026-11-22T06:30:00Z'), discountPaise: 500, roundOffPaise: 0, totalPaise: 9500,
      lines: [{ item_name: 'Atta', qty_milli: 2500, unit: 'kg', line_total_paise: 10000 }],
      payments: [{ mode: 'cash', amount_paise: 5000, direction: 'in', status: 'confirmed' }, { mode: 'credit', amount_paise: 4500, direction: 'in', status: 'confirmed' }],
      balancePaise: 4500,
    };
    const t = receiptText(base);
    expect(t).toContain('*Gupta Store*');
    expect(t).toContain('Verma ji');
    expect(t).toContain('Atta × 2.5 kg = ₹100');
    expect(t).toContain('Discount: −₹5');
    expect(t).toContain('*Total: ₹95*');
    expect(t).toContain('Cash ₹50 + Udhaar ₹45');
    expect(t).toContain('Aapka kul udhaar: ₹45');
    expect(t).toContain('Phir aaiye');
    expect(t).toContain('12:00'); // IST
    expect(receiptText({ ...base, status: 'void' })).toContain('radd');
    const long = receiptText({ ...base, lines: Array.from({ length: 30 }, (_, i) => ({ item_name: `I${i}`, qty_milli: 1000, unit: 'pcs', line_total_paise: 100 })) });
    expect(long).toContain('+5 aur saamaan');
    expect(long).not.toContain('I29 ');
  });
  it('reminder, payment and daily summary texts', () => {
    const r = reminderText({ shopName: 'G', customerName: 'Verma', balancePaise: 125050, upiVpa: 'g@okaxis', shopPhone: null });
    expect(r).toContain('₹1,250.50');
    expect(r).toContain('g@okaxis');
    expect(reminderText({ shopName: 'G', customerName: 'V', balancePaise: 100, upiVpa: null, shopPhone: null })).not.toContain('UPI');
    expect(paymentText({ shopName: 'G', customerName: 'V', amountPaise: 500, mode: 'upi', at: new Date(), balancePaise: 0 })).toContain('koi baaki nahi');
    expect(paymentText({ shopName: 'G', customerName: 'V', amountPaise: 500, mode: 'cash', at: new Date(), balancePaise: -200 })).toContain('advance');
    const d = dailySummaryText({
      shopName: 'G', day: new Date(), bills: 3, netSalesPaise: 30000, returnsPaise: 0, byMode: { cash: 20000, upi: 10000 }, udhaarGivenPaise: 0,
      udhaarCollectedPaise: 500, expensesPaise: 0, outstandingPaise: 9000, voids: 1, lowStock: 2, topItems: [{ name: 'Atta', sales_paise: 20000 }],
    });
    expect(d).toContain('Bikri: *₹300* (3 bill)');
    expect(d).toContain('Cash ₹200 · UPI ₹100');
    expect(d).toContain('1. Atta ₹200');
    expect(d).toContain('1 bill radd hue · 2 item ka stock kam hai');
  });
});

describe('GET /v1/whatsapp/*', () => {
  it('bill receipt goes to the customer’s number; walk-in bill has no number', async () => {
    const it1 = await makeItem(as(O), { name: `Chini ${uuid().slice(0, 4)}`, price_paise: 5000 });
    const phone = newPhone();
    const cu = await makeCustomer(as(O), { name: 'Sharma', phone });
    const b = (await as(O)('POST', '/v1/bills', { ...cashBill([{ id: it1.id, qty: 2000 }], 10000), customer_id: cu.id, payments: [{ mode: 'credit', amount_paise: 10000 }] })).json().bill;
    const r = await as(S)('GET', `/v1/whatsapp/bills/${b.id}`);
    expect(r.statusCode).toBe(200);
    const w = r.json();
    expect(w.url.startsWith(`https://wa.me/91${phone}?text=`)).toBe(true);
    expect(w).toMatchObject({ has_phone: true, to_masked: `******${phone.slice(-4)}` });
    expect(w.text).toContain('Sharma ji');
    expect(w.text).toContain('Udhaar ₹100');
    expect(w.text).toContain('Aapka kul udhaar: ₹100');
    expect(textOf(w.url)).toBe(w.text);
    expect(JSON.stringify(w)).not.toContain('phone_enc');

    const walk = (await as(O)('POST', '/v1/bills', cashBill([{ id: it1.id }], 5000))).json().bill;
    const w2 = (await as(S)('GET', `/v1/whatsapp/bills/${walk.id}`)).json();
    expect(w2).toMatchObject({ has_phone: false, to_masked: null });
    expect(w2.url.startsWith('https://wa.me/?text=')).toBe(true);
    expect(w2.text).not.toContain('udhaar');

    expect((await as(X)('GET', `/v1/whatsapp/bills/${b.id}`)).statusCode).toBe(404);
    expect((await caller(c)('GET', `/v1/whatsapp/bills/${b.id}`)).statusCode).toBe(401);
  });

  it('udhaar reminder: owner/manager only, needs a balance, includes UPI ID', async () => {
    const cu = await makeCustomer(as(O), { name: 'Verma', phone: newPhone(), opening_balance_paise: 75000 });
    const r = await as(M)('GET', `/v1/whatsapp/customers/${cu.id}/reminder`);
    expect(r.statusCode).toBe(200);
    expect(r.json().text).toContain('₹750');
    expect(r.json().text).toContain('ramesh@okaxis');
    expect((await as(S)('GET', `/v1/whatsapp/customers/${cu.id}/reminder`)).statusCode).toBe(403);
    const none = await makeCustomer(as(O));
    expect((await as(O)('GET', `/v1/whatsapp/customers/${none.id}/reminder`)).json().error.code).toBe('NOTHING_DUE');
    expect((await as(X)('GET', `/v1/whatsapp/customers/${cu.id}/reminder`)).statusCode).toBe(404);
  });

  it('payment received: only for that customer’s khata payment; erased customers refused', async () => {
    const cu = await makeCustomer(as(O), { name: 'Gupta', phone: newPhone(), opening_balance_paise: 50000 });
    const p = (await as(S)('POST', `/v1/customers/${cu.id}/payments`, { client_id: uuid(), amount_paise: 20000, mode: 'upi' })).json();
    const r = await as(S)('GET', `/v1/whatsapp/customers/${cu.id}/payments/${p.payment_id}`);
    expect(r.statusCode).toBe(200);
    expect(r.json().text).toContain('₹200 (UPI) mil gaye');
    expect(r.json().text).toContain('Baaki: ₹300');
    const other = await makeCustomer(as(O));
    expect((await as(S)('GET', `/v1/whatsapp/customers/${other.id}/payments/${p.payment_id}`)).statusCode).toBe(404);
  });

  it('daily summary goes to my own number and needs full reports', async () => {
    const shop = await ownerWithShop(c, { settings: { round_off: false } });
    const it1 = await makeItem(as(shop), { name: 'Atta', price_paise: 4000 });
    await as(shop)('POST', '/v1/bills', cashBill([{ id: it1.id, qty: 3000 }], 12000));
    const cu = await makeCustomer(as(shop));
    await as(shop)('POST', '/v1/bills', { ...cashBill([{ id: it1.id }], 4000), customer_id: cu.id, payments: [{ mode: 'credit', amount_paise: 4000 }] });
    await as(shop)('POST', `/v1/customers/${cu.id}/payments`, { client_id: uuid(), amount_paise: 1000, mode: 'cash' });
    const r = await as(shop)('GET', '/v1/whatsapp/daily-summary');
    expect(r.statusCode).toBe(200);
    const w = r.json();
    expect(w.url.startsWith(`https://wa.me/91${shop.phone}?text=`)).toBe(true);
    expect(w.text).toContain('Bikri: *₹160* (2 bill)');
    expect(w.text).toContain('Cash ₹120 · Udhaar ₹40');
    expect(w.text).toContain('Udhaar diya: ₹40 · Udhaar mila: ₹10');
    expect(w.text).toContain('Kul baaki udhaar: ₹30');
    expect(w.text).toContain('1. Atta ₹160');
    expect((await as(S)('GET', '/v1/whatsapp/daily-summary')).statusCode).toBe(403);
    expect((await as(shop)('GET', '/v1/whatsapp/daily-summary?period=yesterday')).json().text).toContain('Bikri: *₹0* (0 bill)');
    expect((await as(shop)('GET', '/v1/whatsapp/daily-summary?period=30d')).statusCode).toBe(400);
  });
});
