import { enterPin, expect, tab, test } from './fixtures';

test.describe('khata (udhaar)', () => {
  test('add a customer with old udhaar from the paper khata, take a payment, send WhatsApp', async ({ app: page, seed }) => {
    await tab(page, 'Khata');
    await page.getByRole('button', { name: '+ Naya' }).click();
    const form = page.getByRole('dialog', { name: 'Naya customer' });
    await form.getByLabel('Naam', { exact: true }).fill('Sunita Devi');
    await form.getByLabel('Phone (optional)').fill('9812345678');
    await form.getByLabel('Udhaar limit ₹').fill('2000');
    await form.getByLabel(/Purana baaki/).fill('350.50');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(form).toBeHidden();

    const row = page.locator('.list-row', { hasText: 'Sunita Devi' });
    await expect(row).toContainText('₹350.50');
    await expect(page.getByText('Kul udhaar:')).toContainText('₹350.50');

    await row.click();
    const ledger = page.getByRole('dialog', { name: 'Sunita Devi' });
    await expect(ledger).toContainText('Baaki: ₹350.50');
    await expect(ledger.locator('.ledger')).toContainText('purana');
    // opening balance can only be entered once
    await expect(ledger.getByLabel('Opening balance')).toHaveCount(0);

    await ledger.getByLabel('Payment amount').fill('100');
    await ledger.getByRole('button', { name: 'Jama' }).click();
    await expect(ledger).toContainText('₹100 mile? Purana ₹350.50 → naya ₹250.50');
    await ledger.getByRole('button', { name: 'Haan' }).click();
    await expect(ledger).toContainText('Baaki: ₹250.50');

    const receipt = ledger.getByRole('link', { name: /Jama ki raseed WhatsApp karo/ });
    await expect(receipt).toHaveAttribute('href', /wa\.me\/919812345678\?text=/);
    await expect(receipt).toContainText('(5678)');
    const reminder = ledger.getByRole('link', { name: /Udhaar yaad dilao/ });
    await expect(reminder).toHaveAttribute('href', /250\.50/);

    await ledger.press('Escape');
    await expect(row).toContainText('₹250.50');
  });

  test('a double tap on "Haan" records the payment once', async ({ app: page, seed }) => {
    const c = await seed.customer('Ramu', { opening_balance_paise: 50000 });
    await tab(page, 'Khata');
    await page.locator('.list-row', { hasText: 'Ramu' }).click();
    const ledger = page.getByRole('dialog', { name: 'Ramu' });
    await ledger.getByLabel('Payment amount').fill('100');
    await ledger.getByRole('button', { name: 'Jama' }).click();
    await ledger.getByRole('button', { name: 'Haan' }).dblclick();
    await expect(ledger).toContainText('Baaki: ₹400');
    const l = await seed.call('GET', `/customers/${c.id}/ledger`);
    expect(l.customer.balance_paise).toBe(40000);
    expect(l.entries.filter((e: any) => e.kind === 'credit')).toHaveLength(1);
  });

  test('opening balance on an existing customer: confirm step, then locked', async ({ app: page, seed }) => {
    await seed.customer('Mohan');
    await tab(page, 'Khata');
    await page.locator('.list-row', { hasText: 'Mohan' }).click();
    const ledger = page.getByRole('dialog', { name: 'Mohan' });
    await ledger.getByLabel('Opening balance').fill('abc');
    await ledger.getByRole('button', { name: 'Daalo' }).click();
    await expect(ledger.getByRole('alert')).toContainText('Raqam sahi daalein');
    await ledger.getByLabel('Opening balance').fill('1200');
    await ledger.getByRole('button', { name: 'Daalo' }).click();
    await ledger.getByRole('button', { name: 'Haan, sahi hai' }).click();
    await expect(ledger).toContainText('Baaki: ₹1,200');
    await expect(ledger.getByLabel('Opening balance')).toHaveCount(0);
  });

  test('edit a customer; search finds them by the new name', async ({ app: page, seed }) => {
    await seed.customer('Pappu');
    await tab(page, 'Khata');
    await page.locator('.list-row', { hasText: 'Pappu' }).click();
    const ledger = page.getByRole('dialog', { name: 'Pappu' });
    await ledger.getByRole('button', { name: 'Naam / phone badlo' }).click();
    const form = page.getByRole('dialog', { name: 'Pappu: badlo' });
    await form.getByLabel('Naam', { exact: true }).fill('Pappu Yadav');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('dialog', { name: 'Pappu Yadav' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByLabel('Search customers').fill('yadav');
    await expect(page.locator('.list-row')).toHaveCount(1);
    await expect(page.locator('.list-row')).toContainText('Pappu Yadav');
  });

  test('erase a customer on request: name goes, the money stays', async ({ app: page, seed }) => {
    const c = await seed.customer('Kamla', { phone: '9811111111', opening_balance_paise: 20000 });
    await tab(page, 'Khata');
    await page.locator('.list-row', { hasText: 'Kamla' }).click();
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'Customer ka data mitao' }).click();
    await enterPin(page); // erasing is an owner-PIN action
    await expect(page.locator('.list-row', { hasText: 'Kamla' })).toHaveCount(0);
    await expect(page.locator('.list-row', { hasText: 'Deleted customer' })).toContainText('₹200');
    const l = await seed.call('GET', `/customers/${c.id}/ledger`);
    expect(l.customer.anonymised).toBe(true);
    expect(l.customer.balance_paise).toBe(20000);
  });

  test('udhaar bill shows up in the khata', async ({ app: page, seed }) => {
    await seed.customer('Geeta');
    await page.reload();
    await page.getByLabel('Type a command').fill('do kilo atta');
    await page.getByLabel('Type a command').press('Enter');
    await page.getByRole('button', { name: 'Complete' }).click();
    const pay = page.getByRole('dialog', { name: /Payment/ });
    await pay.getByRole('button', { name: 'Udhaar' }).click();
    await pay.getByLabel('Customer').selectOption({ label: 'Geeta (₹0)' });
    await pay.getByRole('button', { name: 'Bill pakka karo' }).click();
    await page.getByRole('button', { name: 'Naya bill' }).click();
    await tab(page, 'Khata');
    await expect(page.locator('.list-row', { hasText: 'Geeta' })).toContainText('₹90');
    await page.locator('.list-row', { hasText: 'Geeta' }).click();
    await expect(page.getByRole('dialog', { name: 'Geeta' }).locator('.ledger')).toContainText(/\+₹90/);
  });
});
