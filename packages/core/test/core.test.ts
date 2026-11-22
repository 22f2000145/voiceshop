import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  access, allocate, can, computeBill, devanagariToLatin, financialYear, formatPaise, invoiceNumber, mulDivRound,
  parseCommand, permissionSet, readNumber, refundForReturn, resolveQty, roundOffToRupee, rupeesToPaise,
  schemas, weightedAvgCost, matchItem, BillError, unitLooksMissing, normalise, LIST_DONE, LIST_CANCEL,
} from '../src';

describe('money', () => {
  it('0.1 + 0.2 = 0.3 in paise', () => {
    expect(rupeesToPaise('0.1') + rupeesToPaise('0.2')).toBe(rupeesToPaise('0.3'));
  });
  it('rejects bad rupee strings', () => {
    for (const s of ['1e3', 'abc', '1.234', '', '--1', 'Infinity']) expect(() => rupeesToPaise(s)).toThrow();
  });
  it('formats in Indian style', () => {
    expect(formatPaise(12345678)).toBe('₹1,23,456.78');
    expect(formatPaise(5000)).toBe('₹50');
    expect(formatPaise(-150)).toBe('-₹1.50');
  });
  it('mulDivRound rounds half up and refuses unsafe ints', () => {
    expect(mulDivRound(1500, 333, 1000)).toBe(500); // 499.5 → 500
    expect(mulDivRound(-1500, 333, 1000)).toBe(-500);
    expect(() => mulDivRound(2 ** 53, 1, 1)).toThrow();
    expect(() => mulDivRound(1, 1, 0)).toThrow();
  });
  it('round-off always lands on a whole rupee within ±50 paise', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e9 }), (t) => {
        const r = roundOffToRupee(t);
        return (t + r) % 100 === 0 && r >= -49 && r <= 50;
      }),
    );
  });
  it('allocate always sums exactly and never goes negative', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e8 }), fc.array(fc.integer({ min: 0, max: 1e7 }), { minLength: 1, maxLength: 50 }), (amt, w) => {
        const parts = allocate(amt, w);
        return parts.reduce((s, p) => s + p, 0) === amt && parts.every((p) => p >= 0);
      }),
    );
  });
});

const lineArb = fc.record({
  qty_milli: fc.integer({ min: 1, max: 10_000_000 }),
  unit_price_paise: fc.integer({ min: 0, max: 10_000_000 }),
});

describe('bill totals (property-based)', () => {
  it('total = subtotal − discount + round_off and subtotal = Σ line totals', () => {
    fc.assert(
      fc.property(fc.array(lineArb, { minLength: 1, maxLength: 30 }), fc.boolean(), fc.nat(), (lines, ro, dSeed) => {
        let b;
        try {
          const pre = computeBill(lines, 0);
          const discount = pre.subtotal_paise ? dSeed % (pre.subtotal_paise + 1) : 0;
          b = computeBill(lines, discount, { roundOff: ro });
        } catch (e) {
          return e instanceof BillError && e.code === 'BILL_TOO_LARGE';
        }
        const sumLines = b.lines.reduce((s, l) => s + l.line_total_paise, 0);
        const sumShares = b.lines.reduce((s, l) => s + l.bill_discount_share_paise, 0);
        const sumNet = b.lines.reduce((s, l) => s + l.net_paise, 0);
        return (
          b.subtotal_paise === sumLines &&
          sumShares === b.discount_paise &&
          sumNet === b.subtotal_paise - b.discount_paise &&
          b.total_paise === b.subtotal_paise - b.discount_paise + b.round_off_paise &&
          b.lines.every((l) => l.net_paise >= 0)
        );
      }),
    );
  });
  it('refunds for returning every unit never exceed what was paid', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1000, max: 100000 }), fc.integer({ min: 0, max: 1e7 }), fc.array(fc.integer({ min: 1, max: 1000 }), { minLength: 1, maxLength: 10 }), (qty, net, chunks) => {
        let left = qty;
        let refunded = 0;
        for (const c of chunks) {
          const q = Math.min(left, c);
          if (q <= 0) break;
          refunded += refundForReturn({ qty_milli: qty, net_paise: net }, q);
          left -= q;
        }
        return refunded <= net;
      }),
    );
  });
  it('rejects negative or oversize discounts', () => {
    expect(() => computeBill([{ qty_milli: 1000, unit_price_paise: 100 }], -1)).toThrow(BillError);
    expect(() => computeBill([{ qty_milli: 1000, unit_price_paise: 100 }], 101)).toThrow(BillError);
    expect(() => computeBill([{ qty_milli: 1000, unit_price_paise: 100, line_discount_paise: 101 }])).toThrow(BillError);
  });
  it('weighted average cost', () => {
    expect(weightedAvgCost(10000, 1000, 10000, 2000)).toBe(1500);
    expect(weightedAvgCost(0, null, 5000, 1200)).toBe(1200);
    expect(weightedAvgCost(-3000, 900, 5000, 1200)).toBe(1200);
  });
});

describe('financial year and invoice numbers', () => {
  it('switches on 1 April IST', () => {
    expect(financialYear(new Date('2027-03-31T18:29:00Z'))).toBe('26-27'); // 23:59 IST 31 Mar
    expect(financialYear(new Date('2027-03-31T18:31:00Z'))).toBe('27-28'); // 00:01 IST 1 Apr
  });
  it('invoice numbers fit 16 chars', () => {
    expect(invoiceNumber('A1', '26-27', 123)).toBe('A1/26-27/000123');
    expect(invoiceNumber('A1', '26-27', 4, true)).toBe('A1C/26-27/000004');
    expect(invoiceNumber('Z9', '99-00', 999999, true).length).toBeLessThanOrEqual(16);
    expect(() => invoiceNumber('a1', '26-27', 1)).toThrow();
    expect(() => invoiceNumber('A1', '26-27', 1_000_000)).toThrow();
  });
});

describe('numbers and normalisation', () => {
  const n = (s: string) => readNumber(s.split(' '), 0)?.milli;
  it.each([
    ['do sau pachaas', 250000], ['dhai sau', 250000], ['saadhe teen', 3500], ['paune do', 1750],
    ['sawa', 1250], ['dedh', 1500], ['ek hazaar paanch sau', 1500000], ['2.5', 2500], ['bees', 20000],
    ['saadhe teen sau', 350000], ['saadhe teen hazaar', 3500000], ['ek lakh bees hazaar', 120000000],
  ])('%s = %d', (s, v) => expect(n(s)).toBe(v));
  it('transliterates Devanagari', () => {
    expect(devanagariToLatin('पाँच केजी आटा')).toBe('paanch kejee aataa');
    expect(devanagariToLatin('१२')).toBe('12');
  });
  it('limits input length and never throws on junk', () => {
    fc.assert(fc.property(fc.string({ maxLength: 2000 }), (s) => {
      const r = parseCommand(s);
      return r.normalized.length <= 400 && Array.isArray(r.commands);
    }));
  });
  it('ambiguous when two packets match equally', () => {
    const m = matchItem('colgate', [
      { id: 'a', name: 'Colgate 100 g' },
      { id: 'b', name: 'Colgate 200 g' },
    ]);
    expect(m.ambiguous).toBe(true);
  });
});

describe('quantity resolution', () => {
  const kg = { unit: 'kg' as const, price_paise: 4000 };
  const pcs = { unit: 'pcs' as const, price_paise: 1400 };
  it('rejects unit mismatches and fractional pieces', () => {
    expect(resolveQty({ milli: 1000, unit: 'l' }, kg).ok).toBe(false);
    expect(resolveQty({ milli: 1500 }, pcs)).toMatchObject({ ok: false, code: 'WHOLE_PIECES' });
    expect(resolveQty({ milli: 2000, unit: 'kg' }, pcs).ok).toBe(false);
  });
  it('amount-based sale rounds pieces down', () => {
    expect(resolveQty({ amountPaise: 5000 }, pcs)).toMatchObject({ ok: true, qty_milli: 3000 });
    expect(resolveQty({ amountPaise: 1000 }, pcs)).toMatchObject({ ok: false, code: 'AMOUNT_TOO_SMALL' });
  });
  it('caps quantity', () => {
    expect(resolveQty({ milli: 20_000_000 }, pcs)).toMatchObject({ ok: false, code: 'QTY_TOO_LARGE' });
  });
});

describe('millilitres and grams from voice (Hindi speech-to-text writes units in Devanagari)', () => {
  const litre = { unit: 'l' as const, price_paise: 6000, allow_loose_pcs: false, units: [] };
  const firstItem = (t: string) => {
    const c = parseCommand(t).commands[0] as any;
    expect(c.intent).toBe('ADD_TO_BILL');
    return c.items[0];
  };
  it.each([
    '500 ml doodh', '500ml doodh', '500 ML doodh', '500 एमएल दूध', '500 एम एल दूध', '500 मिली दूध', '500 मिलीलीटर दूध',
    '500 मिली लीटर दूध', 'पांच सौ एमएल दूध', 'दूध 500 मिलीलीटर', '500 m l doodh', '500 milli doodh', '500 mili doodh',
    '500 millilitre doodh', '500 mililitar doodh',
  ])('"%s" is 500 ml = 0.5 L, never 500 L', (t) => {
    const p = firstItem(t);
    expect(p.qty).toEqual({ milli: 500000, unit: 'ml' });
    expect(resolveQty(p.qty, litre)).toEqual({ ok: true, qty_milli: 500 });
  });
  it('grams the same way', () => {
    for (const t of ['250 gm cheeni', '250 ग्राम चीनी', '250 gram cheeni']) expect(firstItem(t).qty).toEqual({ milli: 250000, unit: 'g' });
  });
  it('"mili" is a unit only right after a number (it also means "received")', () => {
    expect(firstItem('doodh mili').qty).toEqual({});
    for (const t of ['emami tel', 'milind']) expect(firstItem(t).qty).toEqual({});
  });
  it('several items in one sentence keep their own units', () => {
    const c = parseCommand('2 kg aata 500 एमएल तेल').commands[0] as any;
    expect(c.items.map((i: any) => i.qty)).toEqual([{ milli: 2000, unit: 'kg' }, { milli: 500000, unit: 'ml' }]);
  });
  it('a big bare number on a loose item asks first ("500 doodh" is probably 500 ml)', () => {
    expect(unitLooksMissing({ milli: 500000 }, litre)).toBe(true);
    expect(unitLooksMissing({ milli: 250000 }, { unit: 'kg' })).toBe(true);
    expect(unitLooksMissing({ milli: 2000 }, litre)).toBe(false);
    expect(unitLooksMissing({ milli: 500000, unit: 'ml' }, litre)).toBe(false);
    expect(unitLooksMissing({ milli: 500000 }, { unit: 'pcs' })).toBe(false);
    expect(unitLooksMissing({ amountPaise: 50000 }, litre)).toBe(false);
  });
});

describe('half / quarter and "N and half"', () => {
  const q = (t: string) => (parseCommand(t).commands[0] as any).items.map((i: any) => i.qty);
  it.each([
    ['half liter doodh', { milli: 500, unit: 'l' }], ['हाफ लीटर दूध', { milli: 500, unit: 'l' }], ['हाफ़ लीटर दूध', { milli: 500, unit: 'l' }],
    ['हाफ किलो चीनी', { milli: 500, unit: 'kg' }], ['क्वार्टर किलो चीनी', { milli: 250, unit: 'kg' }], ['आधा लीटर दूध', { milli: 500, unit: 'l' }],
    ['one and half kg aata', { milli: 1500, unit: 'kg' }], ['two and a half litre tel', { milli: 2500, unit: 'l' }], ['2 and half kg aata', { milli: 2500, unit: 'kg' }],
  ])('%s', (t, want) => expect(q(t)[0]).toEqual(want));
  it('Hindi "do aur aadha" stays two items', () => {
    expect(q('maggi do aur aadha kilo chini')).toEqual([{ milli: 2000 }, { milli: 500, unit: 'kg' }]);
  });
});

describe('spoken list end / cancel words', () => {
  const done = (t: string) => LIST_DONE.test(normalise(t));
  it('recognises "done" words in English and Devanagari, at the end of a phrase', () => {
    for (const t of ['done', 'Done.', 'डन', 'list done', 'लिस्ट डन', 'लिस्ट हो गई', 'लिख लो', 'ऐड करो', 'ऐड कर दो', '2 maggi done']) expect(done(t), t).toBe(true);
    for (const t of ['dhaniya', 'danish', 'ek dabba', 'done maggi', 'bas', 'ho gaya']) expect(done(t), t).toBe(false);
  });
  it('cancel words are whole-phrase only', () => {
    expect(LIST_CANCEL.test(normalise('galat'))).toBe(true);
    expect(LIST_CANCEL.test(normalise('cancel'))).toBe(true);
    expect(LIST_CANCEL.test(normalise('galat maggi'))).toBe(false);
  });
});

describe('permissions', () => {
  it('owner can do everything; staff cannot see cost or change UPI', () => {
    expect(can('owner', 'shop.payment_settings')).toBe(false); // needs PIN
    expect(access('owner', 'shop.payment_settings')).toBe('pin');
    expect(can('owner', 'cost.view')).toBe(true);
    expect(can('staff', 'cost.view')).toBe(false);
    expect(can('staff', 'item.price')).toBe(false);
    expect(can('staff', 'bill.create')).toBe(true);
  });
  it('matches the spec 3.2 matrix: allow / owner PIN / never', () => {
    expect(access('staff', 'bill.void')).toBe('deny');
    expect(access('manager', 'bill.void')).toBe('pin');
    expect(access('owner', 'bill.void')).toBe('pin');
    expect(access('staff', 'bill.return')).toBe('pin');
    expect(access('staff', 'stock.adjust')).toBe('pin');
    expect(access('staff', 'bill.discount_over_limit')).toBe('pin');
    expect(access('staff', 'item.price')).toBe('deny');
    expect(access('staff', 'customer.credit_limit')).toBe('deny');
    expect(access('manager', 'data.export')).toBe('deny');
    expect(access('owner', 'data.export')).toBe('pin');
    expect(access('staff', 'stock.adjust', { 'stock.adjust': false })).toBe('deny');
  });
  it('overrides can never grant owner-only powers', () => {
    expect(can('manager', 'shop.payment_settings', { 'shop.payment_settings': true })).toBe(false);
    expect(can('staff', 'members.manage', { 'members.manage': true })).toBe(false);
    expect(can('staff', 'stock.adjust', { 'stock.adjust': true })).toBe(true);
    expect(can('staff', 'not.real' as any)).toBe(false);
  });
  it('manager defaults', () => {
    const p = permissionSet('manager');
    expect(p).toContain('cost.view');
    expect(p).not.toContain('bill.void');
    expect(p).not.toContain('data.export');
  });
});

describe('schemas', () => {
  it('normalises Indian phone numbers', () => {
    for (const s of ['9876543210', '+919876543210', '09876543210', '91 98765 43210']) expect(schemas.phone.parse(s)).toBe('+919876543210');
    for (const s of ['1234567890', '98765', '+1 2025550123', '98765432100']) expect(() => schemas.phone.parse(s)).toThrow();
  });
  it('rejects unknown fields (mass assignment)', () => {
    expect(() => schemas.CustomerCreate.parse({ name: 'A', balance_paise: 100 })).toThrow();
    expect(() => schemas.ItemUpdate.parse({ shop_id: '0199aaaa-0000-7000-8000-000000000000' })).toThrow();
  });
  it('rejects control chars and angle brackets in names', () => {
    expect(() => schemas.ItemCreate.parse({ name: '<script>', unit: 'pcs', price_paise: 1 })).toThrow();
    expect(() => schemas.ItemCreate.parse({ name: 'a\u0000b', unit: 'pcs', price_paise: 1 })).toThrow();
    expect(schemas.ItemCreate.parse({ name: '  आटा   loose ', unit: 'kg', price_paise: 1 }).name).toBe('आटा loose');
  });
  it('rejects floats and huge numbers for money', () => {
    expect(() => schemas.ExpenseCreate.parse({ client_id: '0199aaaa-0000-7000-8000-000000000000', category: 'rent', amount_paise: 10.5 })).toThrow();
    expect(() => schemas.ExpenseCreate.parse({ client_id: '0199aaaa-0000-7000-8000-000000000000', category: 'rent', amount_paise: 1e15 })).toThrow();
  });
  it('validates UPI and GSTIN', () => {
    expect(schemas.upiVpa.safeParse('ramesh@okaxis').success).toBe(true);
    expect(schemas.upiVpa.safeParse('javascript:alert(1)').success).toBe(false);
    expect(schemas.gstin.safeParse('27abcde1234f1z5').success).toBe(true);
  });
});
