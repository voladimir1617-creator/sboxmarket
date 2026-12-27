// What the owner reads before acting on a person, and what a failed read says.
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const user = { id: 7, displayName: 'gail', steamId64: '76561199900000999', role: 'USER', banned: false };
const now = Date.now();
const tx = (id, type, amount, listingId = null) => ({ id, type, amount, listingId, status: 'COMPLETED', description: type, createdAt: now, updatedAt: now });

async function admin(page) {
  await page.addInitScript(() => localStorage.setItem('sb_cookie_consent', 'all'));
  await page.route('**/api/**', r => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', r => r.fulfill(json({ id: 1, signedIn: true, displayName: 'owner', role: 'ADMIN' })));
  await page.route('**/api/admin/check', r => r.fulfill(json({ admin: true })));
  await page.route('**/api/admin/audit**', r => r.fulfill(json([])));
  await page.route(/\/api\/admin\/users(\?|$)/, r => r.fulfill(json([user])));
  await page.route('**/api/admin/users/7/summary', r => r.fulfill(json({ userId: 7, walletBalance: 292.5, walletFrozen: false })));
  await page.route('**/api/admin/users/7/notes', r => r.fulfill(json({ userId: 7, adminNotes: 'Paid back in May' })));
}
async function open(page) {
  await page.goto('/admin?tab=users');
  await page.getByRole('button', { name: 'View user detail for gail' }).click();
  return page.getByRole('dialog');
}

test('money trail: a deposit refunded to the card is money out, a refunded purchase money in', async ({ page }) => {
  await admin(page);
  await page.route('**/api/admin/users/7/transactions', r => r.fulfill(json([tx(3, 'REFUND', 5, 42), tx(2, 'REFUND', 7.5), tx(1, 'DEPOSIT', 300)])));
  const d = await open(page);
  await expect(d.locator('.db-row').nth(0)).toContainText('+$5.00');
  await expect(d.locator('.db-row').nth(1)).toContainText('\u2212$7.50');
  await expect(d.locator('.db-row').nth(2)).toContainText('+$300.00');
});

test('user: a failed read is said, and unread staff notes cannot be saved over', async ({ page }) => {
  await admin(page);
  let down = true;
  await page.route('**/api/admin/users/7/transactions', r => r.fulfill(down ? json({}, 500) : json([tx(1, 'DEPOSIT', 300)])));
  await page.route('**/api/admin/users/7/notes', r => r.fulfill(down ? json({}, 500) : json({ userId: 7, adminNotes: 'Paid back in May' })));
  const d = await open(page);
  await expect(d.getByRole('alert')).toContainText("Couldn't load: wallet history, staff notes.");
  await expect(d.getByRole('button', { name: 'Save notes' })).toHaveCount(0);
  down = false;
  await d.getByRole('button', { name: 'Retry' }).click();
  await expect(d.getByLabel('Staff notes (not visible to user)')).toHaveValue('Paid back in May');
  await expect(d).toContainText('+$300.00');
  await expect(d.getByRole('alert')).toHaveCount(0);
});

test('banner: a lost connection is said and the text stays', async ({ page }) => {
  await admin(page);
  await page.route('**/api/admin/announcements', r => r.request().method() === 'POST' ? r.abort() : r.fulfill(json([])));
  await page.goto('/admin?tab=announce');
  await page.getByLabel('Banner message').fill('Down for ten minutes');
  await page.getByRole('button', { name: 'Post banner' }).click();
  await expect(page.getByRole('alert')).toContainText('Could not reach the server');
  await expect(page.getByLabel('Banner message')).toHaveValue('Down for ten minutes');
});
