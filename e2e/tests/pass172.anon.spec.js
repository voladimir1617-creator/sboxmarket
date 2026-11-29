// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 172.

const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const slow = (body, ms = 800) => (r) => new Promise((ok) => setTimeout(ok, ms)).then(() => r.fulfill(json(body)));

async function signedIn(page) {
  await page.addInitScript(() => { window.confirm = () => true; });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}
async function asAdmin(page) {
  await signedIn(page);
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
}


// Real jar: never a scratch port.
const base = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';

async function openSaveSearch(page) {
  await page.goto(`${base}/market?q=hat`);
  await page.getByRole('button', { name: 'Save search' }).click();
  const input = page.getByRole('textbox', { name: 'Saved search name' });
  await expect(input).toBeVisible();
  await input.fill('My hats');
  return input;
}

test.describe('pass 172 · one Escape closes one layer (real jar)', () => {
  test('Escape on the Keyboard shortcuts dialog leaves the Save search drawer and its name', async ({ page }) => {
    const input = await openSaveSearch(page);
    const cancel = page.getByRole('dialog', { name: 'Name this preset' }).getByRole('button', { name: 'Cancel' });
    await cancel.focus();
    await page.keyboard.press('?');
    const dlg = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    await expect(dlg).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dlg).toHaveCount(0);
    await expect(input).toHaveValue('My hats');
    await expect(cancel).toBeFocused();
  });

  test('Escape on the open Sort picker leaves the Save search drawer; the next Escape closes it', async ({ page }) => {
    const input = await openSaveSearch(page);
    const chip = page.getByRole('button', { name: 'Sort listings' });
    await chip.click();
    await expect(chip).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(chip).toHaveAttribute('aria-expanded', 'false');
    await expect(input).toHaveValue('My hats');
    await input.focus();
    await page.keyboard.press('Escape');
    await expect(input).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save search' })).toBeFocused();
  });
});
