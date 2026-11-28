import { billLines, chat, control, enterPin, expect, kirana, mic, openApp, tab, test, total, typeCommand } from './fixtures';

test.describe('billing by typing', () => {
  test('several items in one sentence, then cash with change', async ({ app: page, seed }) => {
    await typeCommand(page, 'do kilo atta teen maggi')
    await expect(billLines(page)).toHaveCount(2);
    await expect(billLines(page).nth(0)).toContainText('Atta');
    await expect(billLines(page).nth(0)).toContainText('2 kg');
    await expect(billLines(page).nth(0)).toContainText('₹90');
    await expect(billLines(page).nth(1)).toContainText('Maggi');
    await expect(total(page)).toHaveText('₹132');
    await expect(chat(page)).toContainText('Total ₹132');

    await page.getByRole('button', { name: 'Complete' }).click();
    const pay = page.getByRole('dialog', { name: 'Payment ₹132' });
    await pay.getByLabel('Kitne diye (₹)').fill('200');
    await expect(pay).toContainText('Wapas: ₹68');
    await pay.getByRole('button', { name: 'Bill pakka karo' }).click();

    const receipt = page.locator('.receipt');
    await expect(receipt).toContainText('Sharma Kirana');
    await expect(receipt).toContainText('Wapas dena: ₹68');
    await expect(receipt.locator('.line.total')).toContainText('₹132');
    const wa = receipt.getByRole('link', { name: /WhatsApp raseed/ });
    await expect(wa).toHaveAttribute('href', /^https:\/\/wa\.me\//);

    // the server saved exactly this bill and took the stock out
    const bills = await seed.call('GET', '/bills?limit=5');
    expect(bills.bills[0].total_paise).toBe(13200);
    const items = (await seed.call('GET', '/items')).items as any[];
    expect(items.find((i) => i.name === 'Atta').stock_milli).toBe(48_000);
    expect(items.find((i) => i.name === 'Maggi').stock_milli).toBe(97_000);

    await receipt.getByRole('button', { name: 'Naya bill' }).click();
    await expect(page.getByText('Mic dabaiye aur boliye')).toBeVisible();
    await expect(total(page)).toHaveText('₹0');
  });

  test('half / quarter / sawa / ml quantities and amount-based items', async ({ app: page }) => {
    await typeCommand(page, 'aadha kilo cheeni');
    await expect(billLines(page).filter({ hasText: 'Cheeni' })).toContainText('500 g');
    await typeCommand(page, 'sawa kilo chawal');
    await expect(billLines(page).filter({ hasText: 'Chawal' })).toContainText('1.25 kg');
    await typeCommand(page, '500 ml doodh');
    await expect(billLines(page).filter({ hasText: 'Doodh' })).toContainText('500 ml');
    await typeCommand(page, '100 rupay ka tel');
    await expect(billLines(page).filter({ hasText: 'Sarson Tel' })).toContainText('₹100');
    // 22 + 75 + 28 + 100
    await expect(total(page)).toHaveText('₹225');
  });

  test('same item twice adds up on one line', async ({ app: page }) => {
    await typeCommand(page, 'ek maggi');
    await typeCommand(page, 'do maggi');
    await expect(billLines(page)).toHaveCount(1);
    await expect(billLines(page).first()).toContainText('3 ×');
  });

  test('a missing unit asks first ("500 doodh" is not 500 litres)', async ({ app: page }) => {
    await typeCommand(page, '500 doodh');
    const card = page.getByRole('dialog', { name: 'Pakka?' });
    await expect(card).toContainText('Doodh');
    await expect(card).toContainText('500 ml chahiye to');
    await card.getByRole('button', { name: 'Nahi' }).click();
    await expect(billLines(page)).toHaveCount(0);
  });

  test('unknown item: create it from the card and it lands in the bill', async ({ app: page, seed }) => {
    await typeCommand(page, 'do parle g');
    const card = page.getByRole('dialog', { name: 'Naya item' });
    await expect(card.getByLabel('Naam')).toHaveValue(/Parle G/i);
    await card.getByLabel(/Daam/).fill('10');
    await card.getByRole('button', { name: 'Banao' }).click();
    await expect(billLines(page).filter({ hasText: /Parle G/i })).toContainText('2 ×');
    await expect(total(page)).toHaveText('₹20');
    const items = (await seed.call('GET', '/items')).items as any[];
    expect(items.some((i) => /parle g/i.test(i.name) && i.price_paise === 1000)).toBe(true);
  });

  test('ambiguous word: pick from the card, and the word is learned', async ({ app: page, seed }) => {
    await seed.item('Lux Sabun', 'pcs', 35);
    await seed.item('Lifebuoy Sabun', 'pcs', 30);
    await page.reload();
    await typeCommand(page, 'ek sabun');
    const card = page.getByRole('dialog', { name: /sabun.*kaun sa/i });
    await card.getByRole('button', { name: /Lux Sabun/ }).click();
    await expect(billLines(page).filter({ hasText: 'Lux Sabun' })).toBeVisible();
    await expect.poll(async () => ((await seed.call('GET', '/items')).items as any[]).find((i) => i.name === 'Lux Sabun').aliases.map((a: any) => a.alias)).toContain('sabun');
  });

  test('remove, set quantity, custom price, discount (auto after 2 s) and undo', async ({ app: page }) => {
    await typeCommand(page, 'do kilo atta ek surf teen maggi');
    await expect(total(page)).toHaveText('₹252');

    await typeCommand(page, 'maggi hatao');
    await expect(billLines(page)).toHaveCount(2);
    await expect(total(page)).toHaveText('₹210');

    await page.getByRole('button', { name: '↶ Undo' }).click();
    await expect(billLines(page)).toHaveCount(3);

    await page.getByRole('button', { name: 'Remove Surf Excel' }).click();
    await expect(total(page)).toHaveText('₹132');

    await typeCommand(page, '10 rupay discount');
    const card = page.getByRole('dialog', { name: 'Theek hai?' });
    await expect(card).toContainText('₹10 discount');
    await expect(card).toBeHidden({ timeout: 5000 }); // applies itself
    await expect(total(page)).toHaveText('₹122');
  });

  test('discount can be stopped with "Nahi"', async ({ app: page }) => {
    await typeCommand(page, 'do kilo atta');
    await typeCommand(page, '10 rupay discount');
    await page.getByRole('dialog', { name: 'Theek hai?' }).getByRole('button', { name: 'Nahi' }).click();
    await page.waitForTimeout(2500);
    await expect(total(page)).toHaveText('₹90');
  });

  test('the draft bill survives a reload; Clear empties it', async ({ app: page }) => {
    await typeCommand(page, 'do kilo atta');
    await page.reload();
    await expect(billLines(page).filter({ hasText: 'Atta' })).toBeVisible();
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(page.getByRole('dialog', { name: 'Theek hai?' })).toBeHidden({ timeout: 5000 });
    await expect(billLines(page)).toHaveCount(0);
  });

  test('hold a bill, serve someone else, resume it', async ({ app: page }) => {
    await typeCommand(page, 'do kilo atta');
    await page.getByRole('button', { name: 'Rok do' }).click();
    await expect(billLines(page)).toHaveCount(0);
    await expect(page.locator('.held')).toContainText('Bill 1');

    await typeCommand(page, 'ek maggi');
    await page.locator('.held').getByRole('button', { name: 'Bill 1' }).click();
    // the open bill swaps places with the held one
    await expect(billLines(page).filter({ hasText: 'Atta' })).toBeVisible();
    await expect(billLines(page).filter({ hasText: 'Maggi' })).toHaveCount(0);
    await expect(page.locator('.held button')).toHaveCount(1);
  });

  test('tap-to-add search', async ({ app: page }) => {
    await page.getByLabel('Search items').fill('surf');
    await page.locator('.hits').getByRole('button', { name: 'Surf Excel' }).click();
    await expect(billLines(page).filter({ hasText: 'Surf Excel' })).toContainText('1 ×');
    await expect(page.getByLabel('Search items')).toHaveValue('');
  });

  test('Complete is disabled on an empty bill; "total" and "help" answer in chat', async ({ app: page }) => {
    await expect(page.getByRole('button', { name: 'Complete' })).toBeDisabled();
    await typeCommand(page, 'bill complete karo');
    await expect(chat(page)).toContainText('Bill khaali hai');
    await typeCommand(page, 'ek maggi');
    await typeCommand(page, 'total');
    await expect(chat(page)).toContainText('Total ₹14');
    await typeCommand(page, 'xyzzy plugh');
    await expect(page.getByRole('dialog')).toBeVisible(); // unknown words → "new item?" card, never silently dropped
  });
});

test.describe('payments', () => {
  test('UPI: QR for the exact amount, confirmed on the receipt', async ({ app: page, seed }) => {
    await typeCommand(page, 'do kilo atta');
    await page.getByRole('button', { name: 'Complete' }).click();
    const pay = page.getByRole('dialog', { name: 'Payment ₹90' });
    await pay.getByRole('button', { name: 'UPI' }).click();
    await expect(pay.getByRole('img', { name: 'UPI QR for ₹90' })).toBeVisible();
    await expect(pay).toContainText('sharma@okaxis');
    await pay.getByRole('button', { name: 'Received ✓' }).click();
    await expect(page.locator('.receipt')).toContainText('UPI received ✓');
    const b = (await seed.call('GET', '/bills?limit=1')).bills[0];
    expect(b.total_paise).toBe(9000);
  });

  test('card', async ({ app: page }) => {
    await typeCommand(page, 'ek surf');
    await page.getByRole('button', { name: 'Complete' }).click();
    const pay = page.getByRole('dialog', { name: 'Payment ₹120' });
    await pay.getByRole('button', { name: 'CARD' }).click();
    await pay.getByRole('button', { name: 'Bill pakka karo' }).click();
    await expect(page.locator('.receipt .line.total')).toContainText('₹120');
  });

  test('udhaar: needs a customer, shows the new balance; over the limit needs the owner PIN', async ({ app: page, seed }) => {
    await seed.customer('Ramesh', { credit_limit_paise: 10000 });
    await page.reload();
    await typeCommand(page, 'do kilo atta');
    await page.getByRole('button', { name: 'Complete' }).click();
    const pay = page.getByRole('dialog', { name: 'Payment ₹90' });
    await pay.getByRole('button', { name: 'Udhaar' }).click();
    const go = pay.getByRole('button', { name: 'Bill pakka karo' });
    await expect(go).toBeDisabled();
    await pay.getByLabel('Customer').selectOption({ label: 'Ramesh (₹0)' });
    await expect(pay).toContainText('= ₹90');
    await go.click();
    await expect(page.locator('.receipt')).toContainText('Udhaar ab: ₹90');
    await page.getByRole('button', { name: 'Naya bill' }).click();

    // second bill would take Ramesh to ₹180 > ₹100 limit
    await typeCommand(page, 'do kilo atta');
    await typeCommand(page, 'Ramesh ke khaate mein');
    const pay2 = page.getByRole('dialog', { name: 'Payment ₹90' });
    await expect(pay2.getByLabel('Customer')).toHaveValue(/.+/);
    await pay2.getByRole('button', { name: 'Bill pakka karo' }).click();
    await expect(pay2).toContainText('Credit limit ₹100 se zyada');
    await pay2.getByRole('button', { name: 'Malik ke PIN se aage badho' }).click();
    await enterPin(page);
    await expect(page.locator('.receipt')).toContainText('Udhaar ab: ₹180');
  });

  test('a double tap on "Bill pakka karo" makes one bill', async ({ app: page, seed }) => {
    await typeCommand(page, 'ek maggi');
    await page.getByRole('button', { name: 'Complete' }).click();
    const go = page.getByRole('dialog', { name: 'Payment ₹14' }).getByRole('button', { name: 'Bill pakka karo' });
    await go.dblclick();
    await expect(page.locator('.receipt')).toBeVisible();
    const bills = (await seed.call('GET', '/bills?limit=10')).bills;
    expect(bills).toHaveLength(1);
  });
});

test.describe('billing by voice', () => {
  test('Hindi (Devanagari) phrase, said in one go', async ({ app: page }) => {
    await page.getByText('Poori list bolo').click(); // list mode off: each phrase goes in straight away
    const m = await mic(page);
    await m.start();
    await m.say('दो किलो आटा तीन मैगी');
    await expect(billLines(page)).toHaveCount(2);
    await expect(total(page)).toHaveText('₹132');
    await expect.poll(m.spoken).toContainEqual(expect.stringContaining('Total ₹132'));
    await m.stop();
    await expect(page.getByRole('button', { name: 'Start listening' })).toBeVisible();
  });

  test('list mode: phrases wait until "done", a pause mid-item is joined', async ({ app: page }) => {
    const m = await mic(page);
    await m.start();
    await m.say('do kilo atta');
    await m.say('500 ml');
    await m.say('doodh');
    await expect(page.locator('.heard .heard-row')).toHaveCount(3);
    await expect(billLines(page)).toHaveCount(0); // nothing added yet
    await m.say('done');
    await expect(billLines(page)).toHaveCount(2);
    await expect(billLines(page).filter({ hasText: 'Doodh' })).toContainText('500 ml');
    await expect(page.locator('.heard')).toHaveCount(0);
  });

  test('list mode: a command after the list adds the list first, then runs it', async ({ app: page }) => {
    const m = await mic(page);
    await m.start();
    await m.say('ek surf');
    await m.say('teen maggi');
    await m.say('total');
    await expect(billLines(page)).toHaveCount(2);
    await expect(chat(page)).toContainText('Total ₹162');
  });

  test('list mode: "cancel" throws the waiting list away; ✕ removes one phrase', async ({ app: page }) => {
    const m = await mic(page);
    await m.start();
    await m.say('do kilo atta');
    await m.say('ek surf');
    await page.getByRole('button', { name: 'ek surf hatao' }).click();
    await expect(page.locator('.heard .heard-row')).toHaveCount(1);
    await page.getByRole('button', { name: '✓ Done, bill mein jodo' }).click();
    await expect(billLines(page)).toHaveCount(1);

    await m.say('teen maggi');
    await m.say('list cancel');
    await expect(page.locator('.heard')).toHaveCount(0);
    await expect(billLines(page)).toHaveCount(1);
  });

  test('stopping the mic counts as "done"', async ({ app: page }) => {
    const m = await mic(page);
    await m.start();
    await m.say('do kilo chawal');
    await m.stop();
    await expect(billLines(page).filter({ hasText: 'Chawal' })).toContainText('2 kg');
  });

  test('words still in progress when the browser ends the session are kept, and listening restarts', async ({ app: page }) => {
    await page.getByText('Poori list bolo').click();
    const m = await mic(page);
    await m.start();
    await m.interim('ek surf');
    await m.end();
    await expect(billLines(page).filter({ hasText: 'Surf Excel' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as any).__mic.starts)).toBeGreaterThanOrEqual(2);
  });

  test('"haan" answers a confirm card by voice; earlier items are not lost (stale closure regression)', async ({ app: page }) => {
    await page.getByText('Poori list bolo').click();
    const m = await mic(page);
    await m.start();
    await m.say('do kilo atta');
    await expect(billLines(page)).toHaveCount(1);
    await m.say('500 doodh'); // unit looks missing → card
    await expect(page.getByRole('dialog', { name: 'Pakka?' })).toBeVisible();
    await m.say('haan');
    await expect(page.getByRole('dialog', { name: 'Pakka?' })).toBeHidden();
    await expect(billLines(page)).toHaveCount(2);
    await m.say('teen maggi');
    await expect(billLines(page)).toHaveCount(3);
  });

  test('a spoken payment command opens the right payment mode', async ({ app: page }) => {
    await page.getByText('Poori list bolo').click();
    const m = await mic(page);
    await m.start();
    await m.say('do kilo atta');
    await m.say('500 ka note diya cash');
    const pay = page.getByRole('dialog', { name: 'Payment ₹90' });
    await expect(pay.getByRole('button', { name: 'CASH' })).toHaveClass(/on/);
  });

  test('mic permission denied shows a message', async ({ app: page }) => {
    const m = await mic(page);
    await m.start();
    await page.evaluate(() => (window as any).__mic.deny());
    await expect(page.getByRole('alert')).toContainText('Mic ki permission nahi mili');
  });

  test('English shops listen in en-IN', async ({ page, seed }) => {
    await seed.ownerWithShop({ settings: { language: 'en' } });
    await openApp(page, seed);
    const m = await mic(page);
    await m.start();
    expect(await page.evaluate(() => (window as any).__mic.langs[0])).toBe('en-IN');
  });
});

test.describe('AI help (scripted model)', () => {
  test('an unclear list goes to the review sheet; a corrected name is learned', async ({ page, seed }) => {
    await seed.ownerWithShop({ settings: { ai_enabled: true } });
    const { maggi } = await kirana(seed);
    await openApp(page, seed);
    await control('/ai', { when: 'nudles', answer: { items: [
      // number = position in the ITEMS list the server sends (sorted by name: 1 Atta, 2 Chawal, … 5 Maggi)
      { said: 'aata', number: 1, qty: 2, unit: 'kg' },
      { said: 'nudles', number: null, qty: 3, unit: null }, // the model does not know this word
    ] } });
    await typeCommand(page, 'do kilo aata teen nudles');
    const sheet = page.getByRole('dialog', { name: /Yeh \d item sahi hain/ });
    await expect(sheet).toBeVisible();
    // the shopkeeper picks Maggi for "teen nudles"
    const pick = sheet.getByLabel('nudles: item');
    await pick.selectOption({ label: 'Maggi' });
    await sheet.getByLabel('nudles: kitna').fill('3');
    await sheet.getByRole('button', { name: 'Bill mein jodo' }).click();
    await expect(billLines(page)).toHaveCount(2);
    await expect(total(page)).toHaveText('₹132');
    await expect.poll(async () => ((await seed.call('GET', `/items`)).items as any[]).find((i) => i.id === maggi.id).aliases.map((a: any) => a.alias)).toContain('nudles');
  });

  test('when the AI fails, billing carries on with the normal cards', async ({ page, seed }) => {
    await seed.ownerWithShop({ settings: { ai_enabled: true } });
    await kirana(seed);
    await openApp(page, seed); // nothing scripted for this shop → the fake AI errors
    await typeCommand(page, 'teen noodlez');
    await expect(chat(page)).toContainText('AI abhi nahi mila');
    await expect(page.getByRole('dialog')).toBeVisible();
  });
});

test('tabs all open without errors', async ({ app: page }) => {
  for (const t of ['Saman', 'Khata', 'Stock', 'Hisaab', 'More', 'Bill'] as const) {
    await tab(page, t);
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: t })).toHaveAttribute('aria-current', 'page');
  }
});
