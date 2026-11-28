import { control, expect, kirana, mic, openApp, tab, test, typeCommand } from './fixtures';

// 2×2 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');

test.describe('wholesaler bills', () => {
  test('photo → AI reads it → check lines → save adds stock and cost once; amount owed shows', async ({ page, seed }) => {
    await seed.ownerWithShop({ settings: { ai_enabled: true } });
    const { cheeni } = await kirana(seed);
    await control('/ai', { when: 'Read this bill.', answer: {
      supplier: 'Agarwal Traders', bill_no: 'AT-501', date: '2026-11-20', total_rupees: 2000,
      lines: [{ name: 'Cheeni', qty: 50, unit: 'kg', total_rupees: 2000 }],
    } });
    await openApp(page, seed);
    await tab(page, 'Stock');
    await page.getByRole('button', { name: /Wholesaler ke bill/ }).click();
    await page.locator('input[type=file]').setInputFiles({ name: 'bill.png', mimeType: 'image/png', buffer: PNG });

    const sheet = page.getByRole('dialog', { name: 'Bill check karein' });
    await expect(sheet.getByLabel('Wholesaler ka naam')).toHaveValue('Agarwal Traders');
    await expect(sheet.getByLabel('Bill no.')).toHaveValue('AT-501');
    await expect(sheet.getByLabel('Bill ka total ₹')).toHaveValue('2000');
    await expect(sheet.getByLabel('Cheeni: aapka item')).toHaveValue(cheeni.id);
    await expect(sheet.getByLabel('Cheeni: kitna')).toHaveValue('50');
    await sheet.getByRole('button', { name: 'Save', exact: true }).dblclick();
    await expect(sheet).toBeHidden();

    const it = ((await seed.call('GET', '/items')).items as any[]).find((i) => i.id === cheeni.id);
    expect(it.stock_milli).toBe(100_000); // 50 seeded + 50 from the bill, once
    const list = await seed.call('GET', '/supplier-bills');
    expect(list.bills.filter((b: any) => b.status === 'saved')).toHaveLength(1);
  });

  test('AI off: the photo is kept and the bill is typed by hand', async ({ app: page, seed }) => {
    await tab(page, 'Stock');
    await page.getByRole('button', { name: /Wholesaler ke bill/ }).click();
    await page.locator('input[type=file]').setInputFiles({ name: 'bill.png', mimeType: 'image/png', buffer: PNG });
    const sheet = page.getByRole('dialog', { name: 'Bill check karein' });
    await sheet.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(sheet.getByRole('alert')).toContainText('Wholesaler ka naam daalein');
    await sheet.getByLabel('Wholesaler ka naam').fill('Gupta Agency');
    await sheet.getByLabel('Bill ka total ₹').fill('500');
    await sheet.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(sheet).toBeHidden();
    expect((await seed.call('GET', '/supplier-bills')).bills[0].supplier_name).toBe('Gupta Agency');
  });
});

test.describe('browser security', () => {
  test('markup typed or spoken is shown as text, never run, and never becomes an item name', async ({ app: page }) => {
    const evil = '<img src=x onerror="window.__pwned=1">';
    await typeCommand(page, `ek ${evil}`); // chat bubble + "new item" card prefilled with the words
    const card = page.getByRole('dialog', { name: 'Naya item' });
    await expect(card).toBeVisible();
    await expect(card.getByLabel('Naam', { exact: true })).not.toHaveValue(/[<>"]/); // the parser drops markup from names
    await card.press('Escape');
    await expect(page.getByRole('log', { name: 'Baatcheet' }).locator('.from-you').first()).toHaveText(`ek ${evil}`); // shown literally
    const m = await mic(page);
    await m.start();
    await m.say(`do ${evil}`);
    await expect(page.locator('.heard')).toContainText('<img');
    await expect(page.getByRole('log', { name: 'Baatcheet' })).toContainText('<img');
    expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
    expect(await page.locator('img[src=x]').count()).toBe(0);
  });

  test('login tokens are never readable by page scripts or kept in storage', async ({ app: page }) => {
    await typeCommand(page, 'ek maggi');
    const seen = await page.evaluate(() => ({
      cookie: document.cookie,
      local: JSON.stringify(localStorage),
      session: JSON.stringify(sessionStorage),
    }));
    expect(seen.cookie).toBe('');
    expect(seen.local).not.toMatch(/eyJ|access|refresh|token/i);
    expect(seen.session).not.toMatch(/eyJ|token/i);
    // the draft bill is kept, but only names and quantities
    expect(seen.local).toContain('Maggi');
  });

  test('the page is not allowed to load scripts from elsewhere (CSP)', async ({ app: page }) => {
    const blocked = await page.evaluate(() => new Promise<string>((res) => {
      document.addEventListener('securitypolicyviolation', (e) => res(e.violatedDirective), { once: true });
      const s = document.createElement('script');
      s.src = 'https://example.com/x.js';
      document.body.appendChild(s);
      setTimeout(() => res('none'), 3000);
    }));
    expect(blocked).toMatch(/script-src/);
  });
});
