import { billLines, expect, tab, test, total, typeCommand } from './fixtures';

const group = (page: any, title: string) => page.locator('section').filter({ has: page.getByRole('heading', { name: new RegExp(`^${title} \\(`) }) });
const itemsByName = async (seed: any) => Object.fromEntries(((await seed.call('GET', '/items')).items as any[]).map((i) => [i.name, i]));

test.describe('items (saman)', () => {
  test('new item with opening stock, cost, alias and a pack size; then bill it by the alias and by the pack', async ({ app: page, seed }) => {
    await tab(page, 'Saman');
    await page.getByRole('button', { name: '+ Naya' }).click();
    const form = page.getByRole('dialog', { name: 'Naya item' });
    await form.getByLabel('Naam', { exact: true }).fill('Parle G');
    await form.getByLabel('Bikri daam ₹ / pcs').fill('10');
    await form.getByLabel('Kharid daam ₹ / pcs').fill('8.50');
    await form.getByLabel('Abhi stock (pcs)').fill('48');
    await form.getByLabel('Kam stock alert (pcs)').fill('12');
    await form.getByRole('button', { name: '+ Peti / box' }).click();
    await form.getByLabel('Pack name').selectOption('box');
    await form.getByLabel('box mein kitne pcs').fill('24');
    await form.getByLabel(/Aur naam/).fill('biscuit, parle');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(form).toBeHidden();
    const row = page.locator('.list-row', { hasText: 'Parle G' });
    await expect(row).toContainText('₹10/pcs');
    await expect(row).toContainText('48');
    await expect(row).toContainText('biscuit');

    const it = (await itemsByName(seed))['Parle G'];
    expect(it.cost_paise).toBe(850);
    expect(it.units).toEqual([{ name: 'box', factor_milli: 24000 }]);

    await tab(page, 'Bill');
    await typeCommand(page, 'do biscuit');
    await expect(billLines(page).filter({ hasText: 'Parle G' })).toContainText('2 ×');
    await typeCommand(page, 'ek box parle g');
    await expect(billLines(page).filter({ hasText: 'Parle G' })).toContainText('26 ×');
    await expect(total(page)).toHaveText('₹260');
  });

  test('pack size mistakes are explained, not saved', async ({ app: page }) => {
    await tab(page, 'Saman');
    await page.getByRole('button', { name: '+ Naya' }).click();
    const form = page.getByRole('dialog', { name: 'Naya item' });
    await form.getByLabel('Naam', { exact: true }).fill('Eggs');
    await form.getByLabel('Bikri daam ₹ / pcs').fill('7');
    await form.getByRole('button', { name: '+ Peti / box' }).click();
    await form.getByLabel('Pack name').selectOption('dozen');
    await expect(form.getByLabel('dozen mein kitne pcs')).toHaveValue('12');
    await form.getByLabel('dozen mein kitne pcs').fill('12.5');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(form.getByRole('alert')).toContainText('pura number');
    await form.getByLabel('dozen mein kitne pcs').fill('');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(form.getByRole('alert')).toContainText('sahi daalein');
  });

  test('bad price is refused with a reason', async ({ app: page }) => {
    await tab(page, 'Saman');
    await page.getByRole('button', { name: '+ Naya' }).click();
    const form = page.getByRole('dialog', { name: 'Naya item' });
    await form.getByLabel('Naam', { exact: true }).fill('Kuch');
    await form.getByLabel('Bikri daam ₹ / pcs').fill('12.345');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(form.getByRole('alert')).toContainText('Daam sahi daalein');
  });

  test('a double tap on Save makes one item', async ({ app: page, seed }) => {
    await tab(page, 'Saman');
    await page.getByRole('button', { name: '+ Naya' }).click();
    const form = page.getByRole('dialog', { name: 'Naya item' });
    await form.getByLabel('Naam', { exact: true }).fill('Haldi');
    await form.getByLabel('Bikri daam ₹ / pcs').fill('20');
    await form.getByRole('button', { name: 'Save' }).dblclick();
    await expect(form).toBeHidden();
    const n = ((await seed.call('GET', '/items')).items as any[]).filter((i) => i.name === 'Haldi').length;
    expect(n).toBe(1);
  });

  test('change price (version-checked), add stock inline, archive', async ({ app: page, seed }) => {
    await tab(page, 'Saman');
    await page.locator('.list-row', { hasText: 'Maggi' }).click();
    let form = page.getByRole('dialog', { name: 'Maggi' });
    await form.getByLabel('Bikri daam ₹ / pcs').fill('15');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('.list-row', { hasText: 'Maggi' })).toContainText('₹15/pcs');

    await page.locator('.list-row', { hasText: 'Maggi' }).click();
    form = page.getByRole('dialog', { name: 'Maggi' });
    await form.getByLabel('Stock received').fill('24');
    await form.getByRole('button', { name: '+ Stock' }).dblclick();
    await expect(form).toBeHidden();
    expect((await itemsByName(seed))['Maggi'].stock_milli).toBe(124_000);

    await page.locator('.list-row', { hasText: 'Surf Excel' }).click();
    await page.getByRole('dialog', { name: 'Surf Excel' }).getByRole('button', { name: 'Archive' }).click();
    await expect(page.locator('.list-row', { hasText: 'Surf Excel' })).toHaveCount(0);
  });

  test('someone else changed the price meanwhile: the save is refused, nothing is overwritten', async ({ app: page, seed }) => {
    await tab(page, 'Saman');
    await page.locator('.list-row', { hasText: 'Cheeni' }).click();
    const form = page.getByRole('dialog', { name: 'Cheeni' });
    const it = (await itemsByName(seed))['Cheeni'];
    await seed.call('PATCH', `/items/${it.id}`, { price_paise: 4600, expected_version: it.version });
    await form.getByLabel('Bikri daam ₹ / kg').fill('48');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(form.getByRole('alert')).toBeVisible();
    expect((await itemsByName(seed))['Cheeni'].price_paise).toBe(4600);
  });

  test('Ready list: import the whole kirana list in one tap; already-added items are marked', async ({ page, seed }) => {
    await seed.ownerWithShop();
    await seed.item('Maggi', 'pcs', 14);
    const { openApp } = await import('./fixtures');
    await openApp(page, seed);
    await tab(page, 'Saman');
    await page.getByRole('button', { name: 'Ready list se items jodo' }).click();
    const sheet = page.getByRole('dialog', { name: 'Ready list' });
    const all = sheet.getByRole('button', { name: /Poori .* list jodo \(\d+ item\)/ });
    await expect(all).toBeVisible();
    const n = Number((await all.textContent())!.match(/\((\d+) item\)/)![1]);
    expect(n).toBeGreaterThan(100);
    await all.click();
    await expect(sheet.getByRole('status')).toContainText(/\d+ item jud gaye/);
    await expect(sheet.getByRole('button', { name: /Poori .* list jodo/ })).toHaveCount(0);
    await sheet.press('Escape');
    const count = ((await seed.call('GET', '/items')).items as any[]).length;
    expect(count).toBeGreaterThan(100);
    expect(((await seed.call('GET', '/items')).items as any[]).filter((i) => /^maggi/i.test(i.name)).length).toBeLessThanOrEqual(2);
  });

  test('Ready list: pick a few, change a price', async ({ page, seed }) => {
    await seed.ownerWithShop();
    const { openApp } = await import('./fixtures');
    await openApp(page, seed);
    await tab(page, 'Saman');
    await page.getByRole('button', { name: 'Ready list se items jodo' }).click();
    const sheet = page.getByRole('dialog', { name: 'Ready list' });
    const first = sheet.locator('.starter-row').first();
    const name = (await first.locator('span').first().textContent())!.trim();
    await first.getByRole('checkbox').check();
    await sheet.getByLabel(`${name} daam`).fill('99');
    await sheet.getByRole('button', { name: '1 item jodo' }).click();
    await expect(sheet.getByRole('status')).toContainText('1 item jud gaye');
    const it = ((await seed.call('GET', '/items')).items as any[]).find((i) => i.name === name);
    expect(it.price_paise).toBe(9900);
  });
});

test.describe('stock', () => {
  test('low / out of stock lists, count adjustment, damage', async ({ app: page, seed }) => {
    const dal = await seed.item('Moong Dal', 'kg', 120, { low_level_milli: 2000 });
    await seed.stockIn(dal.id, 1000);
    const salt = await seed.item('Namak', 'pcs', 20, { low_level_milli: 20_000 });
    await tab(page, 'Stock');
    await expect(group(page, 'Khatam')).toContainText('Namak');
    await expect(group(page, 'Kam stock')).toContainText('Moong Dal');

    // counted on the shelf
    await page.locator('.list-row', { hasText: 'Moong Dal' }).first().click();
    let m = page.getByRole('dialog', { name: 'Moong Dal' });
    await m.getByLabel(/Shelf par kitna hai/).fill('5');
    await m.getByRole('button', { name: 'Save' }).click();
    await expect(m).toBeHidden();
    expect((await itemsByName(seed))['Moong Dal'].stock_milli).toBe(5000);

    // damaged packets: needs a quantity; double tap counts once
    await seed.stockIn(salt.id, 10_000);
    await page.reload();
    await tab(page, 'Stock');
    await group(page, 'Kam stock').locator('.list-row', { hasText: 'Namak' }).click();
    m = page.getByRole('dialog', { name: 'Namak' });
    await m.getByRole('button', { name: 'Toota' }).click();
    await m.getByRole('button', { name: 'Save' }).click();
    await expect(m.getByRole('alert')).toContainText('Quantity sahi daalein');
    await m.getByLabel(/Kitna kam/).fill('2');
    await m.getByRole('button', { name: 'Save' }).dblclick();
    await expect(m).toBeHidden();
    expect((await itemsByName(seed))['Namak'].stock_milli).toBe(8000);
  });

  test('count adjustment with an empty box does not zero the stock', async ({ app: page, seed }) => {
    const dal = await seed.item('Masoor Dal', 'kg', 100, { low_level_milli: 10_000 });
    await seed.stockIn(dal.id, 3000);
    await tab(page, 'Stock');
    await page.locator('.list-row', { hasText: 'Masoor Dal' }).first().click();
    const m = page.getByRole('dialog', { name: 'Masoor Dal' });
    await m.getByRole('button', { name: 'Save' }).click();
    await expect(m.getByRole('alert')).toContainText('Quantity sahi daalein');
    expect((await itemsByName(seed))['Masoor Dal'].stock_milli).toBe(3000);
  });

  test('voice stock-in with cost: "10 kilo cheeni aayi 40 rupay kilo"', async ({ app: page, seed }) => {
    await typeCommand(page, 'maal aaya 10 kilo cheeni 40 rupay kilo');
    const card = page.getByRole('dialog', { name: 'Theek hai?' });
    await expect(card).toContainText('Cheeni +10 kg');
    await expect(card).toBeHidden({ timeout: 5000 });
    await expect.poll(async () => (await itemsByName(seed))['Cheeni'].stock_milli).toBe(60_000);
  });

  test('voice damage: "do namak toot gaye" asks first, a double "Haan" counts once', async ({ app: page, seed }) => {
    const salt = await seed.item('Namak', 'pcs', 20);
    await seed.stockIn(salt.id, 10_000);
    await page.reload();
    await typeCommand(page, 'do namak toot gaye');
    await page.getByRole('dialog', { name: 'Pakka?' }).getByRole('button', { name: 'Haan' }).dblclick();
    await expect.poll(async () => (await itemsByName(seed))['Namak'].stock_milli).toBe(8000);
  });

  test('selling takes stock out; "atta kitna bacha" answers', async ({ app: page }) => {
    await typeCommand(page, 'atta kitna bacha');
    await expect(page.getByRole('log', { name: 'Baatcheet' })).toContainText('Atta: 50 kg bacha hai');
  });
});
