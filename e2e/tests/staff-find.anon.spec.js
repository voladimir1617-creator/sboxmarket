// Staff search opens the record that was asked for, never one that merely
// shares its number, and a dialog that acts on a person says which one.
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const trade = (id, buyerUserId) => ({ id, listingId: 60 + id, itemName: 'Hat ' + id, buyerUserId, buyerName: 'b' + buyerUserId, sellerUserId: 9, sellerName: 'sam',
  state: 'PENDING_BUYER_CONFIRM', price: 5, feeAmount: 0.1, createdAt: Date.now(), updatedAt: Date.now() });

async function staff(page, role) {
  await page.addInitScript(() => localStorage.setItem('sb_cookie_consent', 'all'));
  await page.route('**/api/**', r => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', r => r.fulfill(json({ id: 1, signedIn: true, displayName: 'owner', role })));
  await page.route('**/api/admin/check', r => r.fulfill(json({ admin: role === 'ADMIN' })));
  await page.route('**/api/csr/check', r => r.fulfill(json({ csr: true })));
}

test('trades: a word names the kind, and Find keeps the trade a link opened', async ({ page }) => {
  await staff(page, 'ADMIN');
  const rows = [trade(4, 3), trade(5, 4), trade(6, 3)];
  await page.route('**/api/admin/trades**', r => {
    const id = new URL(r.request().url()).searchParams.get('id');
    return r.fulfill(json(id ? rows.filter(t => String(t.id) === id) : rows));
  });
  await page.goto('/admin?tab=trades');
  const box = page.getByLabel(/Find a trade/);
  const row = (n) => page.getByRole('row').filter({ hasText: 'Hat ' + n });
  await expect(row(6)).toBeVisible();
  await box.fill('user 4');
  await box.press('Enter');
  await expect(row(5)).toBeVisible();
  await expect(row(4)).toHaveCount(0);
  await box.fill('https://skinbox.market/profile/trades?trade=6');
  await expect(row(4)).toHaveCount(0);
  const chip = page.getByRole('button', { name: /Showing trade #6 only/ });
  await expect(chip).toBeVisible();
  await page.getByRole('button', { name: 'Find', exact: true }).click();
  await expect(chip).toBeVisible();
  await expect(row(4)).toHaveCount(0);
});

test('support: "#999" shows nobody when no user has that number', async ({ page }) => {
  await staff(page, 'CSR');
  const u = { id: 7, displayName: 'gail', steamId64: '76561199900000999', role: 'USER', balance: 0, recentTx: [] };
  await page.route('**/api/csr/users/lookup**', r => r.fulfill(json({ matches: [u] })));
  await page.goto('/csr');
  await page.getByRole('tab', { name: /Lookup|Look up|Users/ }).click();
  const box = page.getByLabel(/Look up a user/);
  await box.fill('#999');
  await box.press('Enter');
  await expect(page.getByText('No matches.')).toBeVisible();
  await box.fill('#7');
  await box.press('Enter');
  await expect(page.locator('.csr-user-card')).toContainText('#7 · 76561199900000999');
  await page.getByRole('button', { name: 'Give goodwill credit to gail' }).click();
  await expect(page.getByRole('dialog')).toContainText('gail (#7)');
});

test('simulator: Clear sends the confirmation the server asks for', async ({ page }) => {
  await staff(page, 'ADMIN');
  await page.route('**/api/admin/simulate/count', r => r.fulfill(json({ count: 3, simulated: 3 })));
  await page.goto('/admin?tab=simulator');
  const sent = page.waitForRequest(/\/api\/admin\/simulate\/clear/);
  await page.getByRole('button', { name: /^Clear/ }).click();
  const yes = page.getByRole('button', { name: 'Delete simulated' });
  await yes.click();
  expect((await sent).url()).toContain('confirm=true');
});
