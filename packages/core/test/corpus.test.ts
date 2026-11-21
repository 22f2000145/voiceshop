import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { costPerBaseUnit, matchCustomer, matchItem, parseCommand, resolveQty, type Command, type ItemPhrase } from '../src';

const dir = join(__dirname, '../../../spec/voice-corpus');
const cat = JSON.parse(readFileSync(join(dir, 'catalogue.json'), 'utf8'));
const items: any[] = cat.items;
const customers: any[] = cat.customers;
const cases = readdirSync(dir)
  .filter((f) => f.endsWith('.jsonl'))
  .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));

function resolveLines(phrases: ItemPhrase[]) {
  return phrases.map((p) => {
    const m = matchItem(p.query, items);
    const item = items.find((i) => i.id === m.best?.id);
    if (!item || m.ambiguous) return { item: m.best?.id ?? null, ambiguous: m.ambiguous, query: p.query };
    const q = resolveQty(p.qty, item);
    return { item: item.id, qty_milli: q.ok ? q.qty_milli : q.code };
  });
}

function evaluate(c: any): string[] {
  const r = parseCommand(c.text);
  const errs: string[] = [];
  const intent = r.commands.map((x) => x.intent).join('+');
  if (intent !== c.intent) return [`intent ${intent} ≠ ${c.intent} (normalized: "${r.normalized}")`];
  const first = r.commands[0] as Command & Record<string, any>;
  if (c.lines) {
    const got = resolveLines(first.items);
    const want = c.lines.map((l: any) => ({ item: l.item, qty_milli: l.qty_milli }));
    if (JSON.stringify(got) !== JSON.stringify(want)) errs.push(`lines ${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`);
    if (c.lines[0].unit_cost_paise !== undefined) {
      const item = items.find((i) => i.id === c.lines[0].item);
      const uc = first.unitCost;
      const cost = uc ? costPerBaseUnit(uc.pricePaise, uc.unit, item) : null;
      if (!cost || !cost.ok || cost.cost_paise !== c.lines[0].unit_cost_paise) errs.push(`unit cost ${JSON.stringify(cost)} ≠ ${c.lines[0].unit_cost_paise}`);
    }
  }
  if (c.item) {
    const m = matchItem(first.item, items);
    if (m.best?.id !== c.item || m.ambiguous) errs.push(`item ${m.best?.id} (ambiguous ${m.ambiguous}) ≠ ${c.item}`);
  }
  if (c.qty_milli !== undefined) {
    const item = items.find((i) => i.id === c.item);
    const q = resolveQty(first.qty, item);
    if (!q.ok || q.qty_milli !== c.qty_milli) errs.push(`qty ${JSON.stringify(q)} ≠ ${c.qty_milli}`);
  }
  if (c.customer) {
    const m = matchCustomer(first.customer ?? '', customers);
    if (m.best?.id !== c.customer) errs.push(`customer ${first.customer} → ${m.best?.id} ≠ ${c.customer}`);
  }
  for (const [k, f] of [['amount_paise', 'amountPaise'], ['price_paise', 'pricePaise'], ['percent_bp', 'percentBp'], ['tendered_paise', 'tenderedPaise'], ['period', 'period'], ['metric', 'metric'], ['reason', 'reason'], ['category', 'category']] as const) {
    if (c[k] !== undefined && first[f] !== c[k]) errs.push(`${k} ${first[f]} ≠ ${c[k]}`);
  }
  if (c.name !== undefined && first.name !== c.name) errs.push(`name ${first.name} ≠ ${c.name}`);
  return errs;
}

describe('voice corpus', () => {
  const failures: string[] = [];
  for (const c of cases) {
    it(`${c.id}: ${c.text}`, () => {
      const e = evaluate(c);
      if (e.length) failures.push(`${c.id}: ${e.join('; ')}`);
      expect(e).toEqual([]);
    });
  }
  it('accuracy ≥ 95%', () => {
    const acc = 1 - failures.length / cases.length;
    expect(acc).toBeGreaterThanOrEqual(0.95);
  });
});
