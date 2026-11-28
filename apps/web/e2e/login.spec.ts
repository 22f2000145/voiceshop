import { control, enterPin, expect, newPhone, otpFor, PIN, Seed, test } from './fixtures';

test.describe('first login', () => {
  test('new owner: OTP → PIN → new shop → Bill tab', async ({ page }) => {
    const phone = newPhone();
    await control('/reset-limits');
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'VoiceShop' })).toBeVisible();

    const send = page.getByRole('button', { name: 'OTP bhejo' });
    await page.getByLabel('Mobile number').fill(phone);
    await expect(send, 'consent box must be ticked first').toBeDisabled();
    await page.getByText('Main 18+ hoon').click();
    await page.getByText('Main dukaan ka malik hoon').click();
    await send.click();

    const otp = page.getByLabel('OTP (6 digits)');
    await expect(otp).toBeVisible();
    await otp.fill('12ab'); // only digits are kept
    await expect(otp).toHaveValue('12');
    await otp.fill(await otpFor(phone));
    await page.getByRole('button', { name: 'Login' }).click();

    // PIN: weak one refused, mismatch refused, then a good one
    await expect(page.getByRole('dialog', { name: 'Naya PIN banao (4–6 digit)' })).toBeVisible();
    await enterPin(page, '1234');
    await expect(page.getByRole('alert')).toContainText('bahut aasaan');
    await enterPin(page, PIN);
    await expect(page.getByRole('dialog', { name: 'PIN dobara daalo' })).toBeVisible();
    await enterPin(page, '4827');
    await expect(page.getByRole('alert')).toContainText('Dono PIN alag');
    await enterPin(page, PIN);
    await enterPin(page, PIN);

    await expect(page.getByRole('heading', { name: 'Nayi dukaan' })).toBeVisible();
    const start = page.getByRole('button', { name: 'Shuru karo', exact: true });
    await expect(start).toBeDisabled();
    await page.getByLabel('Dukaan ka naam').fill('Gupta General Store');
    await page.getByLabel('UPI ID (QR ke liye)').fill('gupta@okicici');
    await start.click();

    await expect(page.locator('header.top')).toContainText('Gupta General Store');
    await expect(page.locator('header.top')).toContainText('owner');
    await expect(page.getByText('Mic dabaiye aur boliye')).toBeVisible();

    // a reload keeps the session (refresh cookie) and the shop
    await page.reload();
    await expect(page.locator('header.top')).toContainText('Gupta General Store');
  });

  test('wrong OTP shows an error and does not sign in', async ({ page }) => {
    const phone = newPhone();
    await control('/reset-limits');
    await page.goto('/');
    await page.getByLabel('Mobile number').fill(phone);
    await page.getByText('Main 18+ hoon').click();
    await page.getByRole('button', { name: 'OTP bhejo' }).click();
    await expect(page.getByLabel('OTP (6 digits)')).toBeVisible();
    const real = await otpFor(phone);
    await page.getByLabel('OTP (6 digits)').fill(real === '000000' ? '111111' : '000000');
    await page.getByRole('button', { name: 'Login' }).click();
    await expect(page.getByRole('alert')).toContainText(/wrong|expired/i);
    await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);

    // "Number badlo" goes back to the phone step
    await page.getByRole('button', { name: 'Number badlo' }).click();
    await expect(page.getByLabel('Mobile number')).toBeEditable();
  });

  test('invalid phone number is refused with the reason', async ({ page }) => {
    await control('/reset-limits');
    await page.goto('/');
    await page.getByLabel('Mobile number').fill('12345');
    await page.getByText('Main 18+ hoon').click();
    await page.getByRole('button', { name: 'OTP bhejo' }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByLabel('OTP (6 digits)')).toHaveCount(0);
  });

  test('staff on a second device waits for approval; owner box skips it', async ({ browser }) => {
    // owner's first device
    const ctxA = await browser.newContext();
    const a = new Seed(ctxA.request);
    await a.ownerWithShop();

    // same number, new browser, owner box NOT ticked → pending
    const ctxB = await browser.newContext();
    const pageB = await ctxB.newPage();
    await control('/skip-resend-wait');
    await pageB.goto('/');
    await pageB.getByLabel('Mobile number').fill(a.phone);
    await pageB.getByText('Main 18+ hoon').click();
    await pageB.getByRole('button', { name: 'OTP bhejo' }).click();
    await expect(pageB.getByLabel('OTP (6 digits)')).toBeVisible(); // the request has finished: read the new code
    await pageB.getByLabel('OTP (6 digits)').fill(await otpFor(a.phone));
    await pageB.getByRole('button', { name: 'Login' }).click();
    await expect(pageB.getByRole('heading', { name: 'Naya device' })).toBeVisible();

    // "I am the owner" → back to OTP login, this time with the box ticked
    await pageB.getByRole('button', { name: 'Main malik hoon: OTP se login' }).click();
    await control('/reset-limits');
    await pageB.getByLabel('Mobile number').fill(a.phone);
    await pageB.getByText('Main 18+ hoon').click();
    await pageB.getByText('Main dukaan ka malik hoon').click();
    await control('/skip-resend-wait');
    await pageB.getByRole('button', { name: 'OTP bhejo' }).click();
    await expect(pageB.getByLabel('OTP (6 digits)')).toBeVisible(); // the request has finished: read the new code
    await pageB.getByLabel('OTP (6 digits)').fill(await otpFor(a.phone));
    await pageB.getByRole('button', { name: 'Login' }).click();
    await expect(pageB.getByRole('heading', { name: 'Dukaan chuno' })).toBeVisible();
    await pageB.getByRole('button', { name: /Sharma Kirana · owner/ }).click();
    await expect(pageB.locator('header.top')).toContainText('Sharma Kirana');
    await ctxA.close();
    await ctxB.close();
  });
});
