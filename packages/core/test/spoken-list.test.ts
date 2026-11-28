import { describe, expect, it } from 'vitest';
import { joinHeard, matchPhrase, parseCommand, pickTranscript, resolveQty, SHOP_TYPES, STARTER_ITEMS } from '../src';

const shop = (t: string) => STARTER_ITEMS.filter((i) => i.shop_type === t);
const catOf = (t: string) => shop(t).map((i) => ({ id: i.name, name: i.name, aliases: i.aliases }));
const kirana = catOf('kirana');
const bill = (text: string) => {
  const r = parseCommand(text);
  return r.commands.flatMap((c) => (c.intent === 'ADD_TO_BILL' ? c.items.map((p) => {
    const m = matchPhrase(p, kirana);
    if (m.kind !== 'ok') return `${m.kind}:${p.query}`;
    const q = resolveQty(p.qty, shop('kirana').find((i) => i.name === m.id)!);
    return `${m.id} ${q.ok ? q.qty_milli / 1000 : q.code}`;
  }) : [c.intent]));
};
const THREE = ['Atta loose 2', 'Sarson Tel 2', 'Maggi 2'];

describe('every spoken item is kept', () => {
  for (const t of ['2kg aata 2ltr sarson tel and 2 maggie', 'do kilo atta do litre sarson ka tel aur do maggi', 'दो किलो आटा दो लीटर सरसों तेल और दो मैगी',
    'टू केजी आटा टू लीटर सरसों तेल एंड टू मैगी', '2 किलो आटा, 2 लीटर सरसों का तेल, 2 मैगी', 'atta 2 kg sarson tel 2 litre maggi 2', 'two kg atta two litre sarson oil and two maggie'])
    it(t, () => expect(bill(t)).toEqual(THREE));

  it('a ten-item list with mixed units', () => {
    expect(bill('do kilo atta, paanch kilo chawal, ek kilo cheeni, aadha kilo besan, ek litre doodh, chhe ande, do chai patti, teen parle g, ek bread aur das machis')).toHaveLength(10);
  });
  it('oil, milk, ghee and dahi by kg, litre, gram, ml and packet', () => {
    expect(bill('2 kg sarson tel')).toEqual(['Sarson Tel 2.2']);
    expect(bill('do litre sarson tel')).toEqual(['Sarson Tel 2']);
    expect(bill('500 gram sarson tel')).toEqual(['Sarson Tel 0.55']);
    expect(bill('aadha kilo doodh, 250 ml doodh, do packet doodh')).toEqual(['Doodh 0.485', 'Doodh 0.25', 'Doodh 1']);
    expect(bill('ek litre desi ghee aur 500 ml dahi')).toEqual(['Desi Ghee 0.91', 'Dahi 0.515']);
    expect(bill('ek litre aata')).toEqual(['Atta loose UNIT_MISMATCH']); // still refused where it makes no sense
    expect(bill('do kilo maggi')).toEqual(['Maggi UNIT_MISMATCH']);
  });
  it('a list longer than 300 characters is not cut', () => {
    const t = Array.from({ length: 12 }, () => 'दो किलो आटा और दो लीटर सरसों का तेल').join(' और ');
    expect(t.length).toBeGreaterThan(300);
    expect(bill(t)).toHaveLength(24);
  });
  it('expense words inside items stay items; real expenses still work', () => {
    expect(bill('2 kg aata aur do chai patti')).toHaveLength(2);
    for (const t of ['bijli ka bill 1500', 'chai nashta 50 rupaye', 'kiraya 5000 diya', 'auto 100']) expect(parseCommand(t).commands[0]!.intent, t).toBe('EXPENSE');
  });
  for (const t of SHOP_TYPES)
    it(`${t}: every starter name works alone and inside a list`, () => {
      const cat = catOf(t);
      const bad: string[] = [];
      for (const i of shop(t))
        for (const n of [i.name, ...i.aliases])
          for (const [text, at, count] of [[`do ${n}`, 0, 1], [`teen zzqx, do ${n} aur ek wwqy`, 1, 3]] as const) {
            const c = parseCommand(text).commands;
            const p = c.length === 1 && c[0]!.intent === 'ADD_TO_BILL' && c[0]!.items.length === count ? c[0]!.items[at] : undefined;
            const m = p && matchPhrase(p, cat);
            if (!p || p.qty.milli !== 2000 || !m || m.kind === 'unknown' || (m.kind === 'ok' && m.id !== i.name)) bad.push(text);
          }
      expect(bad).toEqual([]);
    });
});

describe('joinHeard (pauses)', () => {
  const j = (...p: string[]) => bill(joinHeard(p, kirana));
  it('joins a pause inside an item, separates two items', () => {
    expect(j('500 ml', 'doodh')).toEqual(['Doodh 0.5']);
    expect(j('2 litre sarson', 'tel', '2 maggi')).toEqual(['Sarson Tel 2', 'Maggi 2']);
    expect(j('atta', 'maggi', 'cheeni')).toEqual(['Atta loose 1', 'Maggi 1', 'Cheeni 1']);
    expect(j('2 kg aata', '2 ltr sarson tel and', '2 maggie')).toEqual(THREE);
    expect(j('दो किलो आटा', 'दो लीटर सरसों तेल', 'दो मैगी')).toEqual(THREE);
  });
  it('a quantity said alone belongs to the next item when the one before already has a quantity', () => {
    expect(j('do kilo atta', '500 ml', 'doodh')).toEqual(['Atta loose 2', 'Doodh 0.5']);
    expect(j('teen maggi', 'aadha kilo', 'cheeni')).toEqual(['Maggi 3', 'Cheeni 0.5']);
    expect(j('दो किलो आटा', 'आधा लीटर', 'दूध')).toEqual(['Atta loose 2', 'Doodh 0.5']);
  });
  it('a quantity said alone finishes the item before it when that item had none', () => {
    expect(j('atta', 'do kilo')).toEqual(['Atta loose 2']);
    expect(j('atta', 'do kilo', 'teen maggi')).toEqual(['Atta loose 2', 'Maggi 3']);
  });
});

describe('pickTranscript', () => {
  it('prefers a transcript that fits the catalogue', () => expect(pickTranscript(['do kilo qzart', 'do kilo atta'], kirana)).toBe('do kilo atta'));
  it('never changes a quantity or swaps a command', () => {
    expect(pickTranscript(['do kilo qzart', 'sau kilo atta'], kirana)).toBe('do kilo qzart');
    expect(pickTranscript(['total', 'do kilo atta'], kirana)).toBe('total');
    expect(pickTranscript(['do maggi', 'do maggi aur atta'], kirana)).toBe('do maggi');
  });
});

describe('stock arriving (said many ways)', () => {
  const stockIn = (t: string) => {
    const c = parseCommand(t).commands;
    expect(c).toHaveLength(1);
    expect(c[0]!.intent, t).toBe('STOCK_IN');
    return c[0] as Extract<ReturnType<typeof parseCommand>['commands'][number], { intent: 'STOCK_IN' }>;
  };
  it('items before the word', () => {
    expect(stockIn('10 kilo cheeni aayi 40 rupay kilo')).toMatchObject({ items: [{ query: 'cheeni', qty: { milli: 10000, unit: 'kg' } }], unitCost: { pricePaise: 4000, unit: 'kg' } });
  });
  it('items after a leading "maal aaya" / "stock aaya", price at the end', () => {
    expect(stockIn('maal aaya 10 kilo cheeni 40 rupay kilo')).toMatchObject({ items: [{ query: 'cheeni', qty: { milli: 10000 } }], unitCost: { pricePaise: 4000, unit: 'kg' } });
    expect(stockIn('maal aaya 20 peti parle g 300 ki peti')).toMatchObject({ items: [{ query: 'parle g', qty: { milli: 20000, unit: 'peti' } }], unitCost: { pricePaise: 30000, unit: 'peti' } });
    expect(stockIn('stock aaya do bora chawal 1500 ka bora')).toMatchObject({ items: [{ query: 'chawal' }], unitCost: { pricePaise: 150000, unit: 'bora' } });
    expect(stockIn('maal aaya 50 maggi')).toMatchObject({ items: [{ query: 'maggi', qty: { milli: 50000 } }] });
    expect(stockIn('maal aaya 50 maggi').unitCost).toBeUndefined();
  });
  it('Devanagari, as Chrome hi-IN sends it', () => {
    expect(stockIn('दस किलो चीनी आई चालीस रुपये किलो')).toMatchObject({ items: [{ qty: { milli: 10000, unit: 'kg' } }], unitCost: { pricePaise: 4000, unit: 'kg' } });
    expect(stockIn('पचास मैगी आई बारह वाली')).toMatchObject({ items: [{ qty: { milli: 50000 } }], unitCost: { pricePaise: 1200 } });
    expect(stockIn('दस किलो चीनी आया').items).toHaveLength(1);
    expect(stockIn('बीस पेटी पारले जी आए')).toMatchObject({ items: [{ qty: { milli: 20000, unit: 'peti' } }] });
    expect(stockIn('माल आया दस किलो चीनी चालीस रुपये किलो')).toMatchObject({ unitCost: { pricePaise: 4000 } });
  });
  it('"kitna aaya" is a question about takings, not stock', () => {
    expect(parseCommand('aaj kitna aaya').commands[0]!.intent).toBe('REPORT');
  });
  it('billing sentences are unchanged', () => {
    expect(parseCommand('do kilo atta teen maggi').commands[0]!.intent).toBe('ADD_TO_BILL');
    expect(parseCommand('do sau ka tel').commands[0]!.intent).toBe('ADD_TO_BILL');
  });
});
