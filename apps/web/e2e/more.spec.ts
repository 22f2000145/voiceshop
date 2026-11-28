import { enterPin, expect, newPhone, openApp, PIN, Seed, tab, test, typeCommand } from './fixtures';

async function sellCash(page: any, text: string) {
  await typeCommand(page, text);
  await page.getByRole('button', { name: 'Complete' }).click();
  await page.getByRole('dialog', { name: /Payment/ }).getByRole('button', { name: 'Bill pakka karo' }).click();
  await page.getByRole('button', { name: 'Naya bill' }).click();
}

async function more(page: any, section: string) {
  await tab(page, 'More');
  await page.getByRole('button', { name: `${section} ›` }).click();
}

test.describe('bills: return and void', () => {
  test('partial return puts stock back and refunds; a double tap returns once', async ({ app: page, seed }) => {
    await sellCash(page, 'teen maggi');
    await more(page, 'Bills, wapsi, void');
    await page.locator('.list-row').first().click();
    const bill = page.getByRole('dialog').last();
    await bill.getByLabel('Return quantity for Maggi').fill('1');
    let alerted = '';
    page.on('dialog', (d) => { alerted = d.message(); void d.accept(); });
    await bill.getByRole('button', { name: 'Wapsi karo' }).dblclick();
    await expect.poll(() => alerted).toContain('Wapas dena: ₹14');
    await expect(page.locator('.list-row').filter({ hasText: 'wapsi' })).toHaveCount(1);
    const items = (await seed.call('GET', '/items')).items as any[];
    expect(items.find((i) => i.name === 'Maggi').stock_milli).toBe(98_000);
  });

  test('void needs a reason and the owner PIN; the voided bill is marked', async ({ app: page, seed }) => {
    await sellCash(page, 'do kilo atta');
    await more(page, 'Bills, wapsi, void');
    await page.locator('.list-row').first().click();
    const bill = page.getByRole('dialog').last();
    const voidBtn = bill.getByRole('button', { name: 'Bill void karo (PIN)' });
    await expect(voidBtn).toBeDisabled();
    await bill.getByLabel('Void ka kaaran').fill('galat bill bana');
    await voidBtn.click();
    await enterPin(page);
    await expect(page.locator('.list-row').first()).toContainText('void');
    expect(((await seed.call('GET', '/items')).items as any[]).find((i) => i.name === 'Atta').stock_milli).toBe(50_000);
  });

  test('wrong owner PIN is refused and asked again', async ({ app: page }) => {
    await sellCash(page, 'ek maggi');
    await more(page, 'Bills, wapsi, void');
    await page.locator('.list-row').first().click();
    const bill = page.getByRole('dialog').last();
    await bill.getByLabel('Void ka kaaran').fill('test void');
    await bill.getByRole('button', { name: 'Bill void karo (PIN)' }).click();
    await enterPin(page, '9999');
    await expect(page.getByRole('dialog', { name: 'Malik ka PIN' })).toContainText('Galat PIN');
    await page.getByRole('dialog', { name: 'Malik ka PIN' }).getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('.list-row').first()).not.toContainText('void');
  });
});

test.describe('expenses, settings, audit, export', () => {
  test('expense: bad amount refused; a double tap adds one', async ({ app: page, seed }) => {
    await more(page, 'Kharcha');
    await page.getByRole('button', { name: 'Add' }).click();
    await expect(page.getByRole('alert')).toContainText('Raqam sahi daalein');
    await page.getByLabel('Category').selectOption('electricity');
    await page.getByLabel('Amount').fill('1250');
    await page.getByLabel('Note').fill('November bill');
    await page.getByRole('button', { name: 'Add' }).dblclick();
    await expect(page.locator('.line', { hasText: 'November bill' })).toHaveCount(1);
    await expect(page.locator('.line', { hasText: 'November bill' })).toContainText('₹1,250');
    expect((await seed.call('GET', '/expenses?limit=50')).expenses).toHaveLength(1);
  });

  test('shop settings: name and footer show on the receipt; round off off', async ({ app: page }) => {
    await more(page, 'Dukaan settings');
    await page.getByLabel('Naam', { exact: true }).fill('Sharma General Store');
    await page.getByLabel('Bill ke neeche').fill('Phir aaiye!');
    await page.getByText('Rupaye mein round off').click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Save ho gaya')).toBeVisible();
    await expect(page.locator('header.top')).toContainText('Sharma General Store');

    await tab(page, 'Bill');
    await typeCommand(page, '250 gram cheeni'); // ₹11.00 exactly
    await typeCommand(page, '100 gram cheeni'); // 350 g × ₹44 = ₹15.40, no round off
    await expect(page.locator('.total-bar .total')).toHaveText('₹15.40');
    await page.getByRole('button', { name: 'Complete' }).click();
    await page.getByRole('dialog', { name: /Payment/ }).getByRole('button', { name: 'Bill pakka karo' }).click();
    await expect(page.locator('.receipt')).toContainText('Phir aaiye!');
    await expect(page.locator('.receipt h2')).toHaveText('Sharma General Store');
  });

  test('UPI ID change needs the PIN and is used for the next QR', async ({ app: page }) => {
    await more(page, 'Dukaan settings');
    await page.getByLabel(/UPI ID/).fill('newsharma@oksbi');
    await page.getByRole('button', { name: 'UPI ID save karo' }).click();
    await enterPin(page, PIN);
    await expect(page.getByText('UPI ID badal diya')).toBeVisible();
    await tab(page, 'Bill');
    await typeCommand(page, 'ek maggi');
    await page.getByRole('button', { name: 'Complete' }).click();
    const pay = page.getByRole('dialog', { name: /Payment/ });
    await pay.getByRole('button', { name: 'UPI' }).click();
    await expect(pay).toContainText('newsharma@oksbi');
  });

  test('activity log verifies its hash chain', async ({ app: page }) => {
    await sellCash(page, 'ek maggi');
    await more(page, 'Activity log');
    await expect(page.getByText(/Log sahi hai \(\d+ entries, chain verified\)/)).toBeVisible();
    await expect(page.locator('.line', { hasText: 'bill.create' }).first()).toBeVisible();
  });

  test('CSV export asks for the PIN and downloads', async ({ app: page }) => {
    await sellCash(page, 'ek maggi');
    await more(page, 'Data export / account');
    const dl = page.waitForEvent('download');
    await page.getByRole('button', { name: 'bills', exact: true }).click();
    await enterPin(page);
    const file = await dl;
    expect(file.suggestedFilename()).toBe('voiceshop-bills.csv');
    const text = await (await file.createReadStream()).toArray().then((c) => Buffer.concat(c).toString());
    expect(text.split('\n')[0]).toContain('invoice_no');
    expect(text).toContain('1400');
  });

  test('logout ends the session; reload stays logged out', async ({ app: page }) => {
    await tab(page, 'More');
    await page.getByRole('button', { name: 'Logout' }).click();
    await expect(page.getByRole('heading', { name: 'VoiceShop' })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel('Mobile number')).toBeVisible();
  });

  test('app locks after 5 minutes idle and opens with the PIN', async ({ page, seed }) => {
    await page.clock.install();
    await seed.ownerWithShop();
    await openApp(page, seed);
    await page.clock.fastForward('05:30');
    await expect(page.getByRole('dialog', { name: 'App locked — PIN daalo' })).toBeVisible();
    await enterPin(page, '9999');
    await expect(page.getByRole('alert')).toBeVisible();
    await enterPin(page);
    await expect(page.getByRole('dialog', { name: 'App locked — PIN daalo' })).toBeHidden();
  });
});

test.describe('staff', () => {
  test('owner adds staff (PIN); staff logs in on their phone and sees only what they may do', async ({ app: page, seed, browser }) => {
    const staffPhone = newPhone();
    await more(page, 'Staff');
    await page.getByLabel('Phone').fill(staffPhone);
    await page.getByLabel('Naam').fill('Raju');
    await page.getByRole('button', { name: 'Add (PIN)' }).click();
    await enterPin(page);
    await expect(page.locator('.line', { hasText: 'Raju' })).toContainText('staff');

    const ctx = await browser.newContext({ reducedMotion: 'reduce' });
    const sp = await ctx.newPage();
    const staff = new Seed(ctx.request, staffPhone);
    await staff.login(false);
    await staff.call('POST', '/auth/pin', { pin: '7391' });
    await staff.refresh(seed.shopId);
    await openApp(sp, staff);
    await expect(sp.locator('header.top')).toContainText('staff');

    // staff can bill
    await typeCommand(sp, 'ek maggi');
    await sp.getByRole('button', { name: 'Complete' }).click();
    await sp.getByRole('dialog', { name: /Payment/ }).getByRole('button', { name: 'Bill pakka karo' }).click();
    await expect(sp.locator('.receipt')).toBeVisible();
    await sp.getByRole('button', { name: 'Naya bill' }).click();

    // staff cannot see owner-only sections or the full report
    await tab(sp, 'More');
    for (const s of ['Staff', 'Data export / account', 'Dukaan settings']) await expect(sp.getByRole('button', { name: `${s} ›` })).toHaveCount(0);
    await tab(sp, 'Hisaab');
    await expect(sp.getByText(/Aaj \d+ bill/)).toBeVisible();
    await expect(sp.getByText('Andaazan munafa')).toHaveCount(0);
    await tab(sp, 'Saman');
    await expect(sp.getByRole('button', { name: 'Ready list se items jodo' })).toHaveCount(0);

    // a voice price change by staff is refused by the server
    await tab(sp, 'Bill');
    await typeCommand(sp, 'maggi ka daam 20 rupay');
    await sp.getByRole('dialog', { name: 'Pakka?' }).getByRole('button', { name: 'Haan' }).click();
    await expect(sp.getByRole('alert')).toContainText('not allowed');
    const maggi = ((await seed.call('GET', '/items')).items as any[]).find((i) => i.name === 'Maggi');
    expect(maggi.price_paise).toBe(1400);

    // owner suspends staff → staff is signed out of the shop
    await page.getByRole('button', { name: 'Rok do' }).click();
    await enterPin(page);
    await expect(page.locator('.line', { hasText: 'Raju' })).toContainText('suspended');
    await sp.reload();
    await expect(sp.locator('header.top')).toHaveCount(0);
    await ctx.close();
  });
});

test.describe('reports', () => {
  test('sales, payment split, top items and estimated profit', async ({ app: page }) => {
    await sellCash(page, 'do kilo atta');
    await sellCash(page, 'teen maggi');
    await tab(page, 'Hisaab');
    const stat = (l: string) => page.locator('.stat').filter({ has: page.getByText(l, { exact: true }) }).locator('.stat-v');
    await expect(stat('Bikri')).toHaveText('₹132');
    await expect(stat('Bill')).toHaveText('2');
    // cost: atta ₹30/kg, maggi ₹10 → profit (90-60) + (42-30) = ₹42
    await expect(stat('Andaazan munafa')).toHaveText('₹42');
    await expect(page.locator('.line', { hasText: 'cash' })).toContainText('₹132');
    await expect(page.locator('h3', { hasText: 'Sabse zyada bika' }).locator('xpath=following-sibling::div[1]')).toContainText('Atta');
    await expect(page.getByRole('link', { name: /Aaj ka hisaab mujhe WhatsApp karo/ })).toHaveAttribute('href', /wa\.me/);
    await page.getByRole('button', { name: '7 din' }).click();
    await expect(stat('Bikri')).toHaveText('₹132');
  });

  test('voice: "aaj kitna bika"', async ({ app: page }) => {
    await sellCash(page, 'ek surf');
    await typeCommand(page, 'aaj kitna bika');
    await expect(page.getByRole('log', { name: 'Baatcheet' })).toContainText('1 bill, bikri ₹120');
  });
});
