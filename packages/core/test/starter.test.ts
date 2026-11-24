import { describe, expect, it } from 'vitest';
import { matchItem, normalise, schemas, SHOP_TYPES, STARTER_ITEMS } from '../src';

describe('starter catalogue data', () => {
  it('is valid, with unique keys and names', () => {
    expect(new Set(STARTER_ITEMS.map((i) => i.key)).size).toBe(STARTER_ITEMS.length);
    for (const i of STARTER_ITEMS) {
      const { key, shop_type, ...item } = i;
      const r = schemas.ItemCreate.safeParse(item);
      expect(r.success, `${key} ${JSON.stringify(r.error?.issues)}`).toBe(true);
      expect(i.price_paise, key).toBeGreaterThan(0);
      for (const a of [i.name, ...i.aliases]) expect(normalise(a).length, `${key} ${a}`).toBeGreaterThan(0);
    }
  });
  for (const t of SHOP_TYPES)
    it(`${t}: saying an item's name finds that item`, () => {
      const items = STARTER_ITEMS.filter((i) => i.shop_type === t);
      const cat = items.map((i) => ({ id: i.key, name: i.name, aliases: i.aliases }));
      const bad = items.filter((i) => { const m = matchItem(normalise(i.name), cat); return m.best?.id !== i.key || m.ambiguous; });
      expect(bad.map((i) => i.name)).toEqual([]);
    });
});
