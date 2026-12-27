// @ts-check
const { test, expect } = require('@playwright/test');

// The staff pages on a phone and at a desk: no table scrolls sideways, a
// pasted id or link finds its trade, user or listing, and a queue that failed
// to load is never shown as an empty one.
const json = (o, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(o) });
const ME = { id: 3, steamId64: '76561198000000003', displayName: 'carol' };
async function staff(page, role) {
  await page.addInitScript(() => localStorage.setItem('sb_cookie_consent', 'all'));
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ ...ME, role, signedIn: true, sessionEpoch: 0 })));
  await page.route('**/api/admin/**', (r) => r.fulfill(json(/stats/.test(r.request().url()) ? {} : [])));
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: role === 'ADMIN' })));
  await page.route('**/api/csr/**', (r) => r.fulfill(json({})));
  await page.route('**/api/csr/check', (r) => r.fulfill(json({ csr: true })));
}
const trade = (id, extra) => ({
  id, listingId: 60 + id, itemName: 'Hat ' + id, price: 100, feeAmount: 2, state: 'PENDING_BUYER_CONFIRM', sentAt: 1,
  buyerUserId: 4, buyerName: 'erin', sellerUserId: 5, sellerName: 'dave', createdAt: 1, updatedAt: id, ...extra
});

test('a trade is found by number, link, listing link and name', async ({ page }) => {
  await staff(page, 'ADMIN');
  await page.route('**/api/admin/trades?**', (r) => {
    const id = new URL(r.request().url()).searchParams.get('id');
    return r.fulfill(json(id ? [trade(Number(id))] : [trade(1), trade(2, { sellerName: 'zoe', sellerUserId: 9 })]));
  });
  await page.goto('/admin?tab=trades');
  const box = page.getByRole('textbox', { name: /Find a trade/ });
  const rows = page.locator('.db-table tbody tr');
  await box.fill('#77');
  await box.press('Enter');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('#77');
  await box.fill('https://skinbox.example/profile/trades?highlight=88');
  await expect(rows).toContainText('#88');
  await box.fill('https://skinbox.example/item/8?listing=62');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Hat 2');
  await box.fill('ZOE');
  await expect(rows).toHaveCount(1);
  await box.fill('nobody');
  await expect(page.locator('#admin-tabpanel')).toContainText('No trade matches that');
});

test('releasing and cancelling a trade name who gets how much', async ({ page }) => {
  await staff(page, 'ADMIN');
  await page.route('**/api/admin/trades?**', (r) => r.fulfill(json([trade(1)])));
  await page.goto('/admin?tab=trades&state=ALL');
  await page.getByRole('button', { name: 'Release to seller' }).click();
  await expect(page.locator('.reason-drawer')).toContainText('dave gets $98.00: the $100.00 price less our $2.00 fee.');
  await page.getByRole('button', { name: 'Cancel and refund' }).click();
  await expect(page.locator('.reason-drawer')).toContainText('erin gets $100.00 back in their wallet. dave is not paid.');
});

test('a pasted stall, Steam or trade-offer link searches for that user', async ({ page }) => {
  await staff(page, 'ADMIN');
  const asked = [];
  await page.route('**/api/admin/users?**', (r) => { asked.push(new URL(r.request().url()).searchParams.get('search')); return r.fulfill(json([])); });
  await page.goto('/admin?tab=users');
  const box = page.getByRole('textbox', { name: /Search by name/ });
  for (const [text, wanted] of [
    ['https://skinbox.example/stall/42', '#42'],
    ['https://steamcommunity.com/profiles/76561198000000042/', '76561198000000042'],
    ['https://steamcommunity.com/tradeoffer/new/?partner=39734314&token=abc', '76561198000000042']
  ]) {
    await box.fill(text);
    await expect.poll(() => asked.at(-1)).toBe(wanted);
  }
});

test('a listing opens from its link and can be removed from there', async ({ page }) => {
  await staff(page, 'ADMIN');
  const l = { id: 61, price: 5, status: 'ACTIVE', sellerName: 'dave', item: { id: 8, name: 'Wizard Gown' } };
  await page.route('**/api/listings/61', (r) => r.fulfill(json(l)));
  let sent;
  await page.route('**/api/admin/listings/61/remove', (r) => { sent = r.request().postDataJSON(); return r.fulfill(json({ id: 61, status: 'CANCELLED' })); });
  await page.goto('/admin?tab=reported');
  await page.getByRole('textbox', { name: /Find a listing/ }).fill('https://skinbox.example/item/8?listing=61');
  await page.getByRole('button', { name: /^Remove listing #61/ }).click();
  await expect(page.locator('.reason-drawer')).toContainText('no money moves');
  await page.locator('.reason-drawer textarea').fill('Fake item');
  await page.locator('.reason-drawer').getByRole('button', { name: 'Remove listing' }).click();
  await expect(page.locator('#admin-tabpanel')).toContainText('#61 · $5.00 · dave · Removed');
  expect(sent).toEqual({ reason: 'Fake item' });
});

test('a late frame does not undo the selection in the reason box', async ({ page }) => {
  await staff(page, 'ADMIN');
  await page.route('**/api/listings/61', (r) => r.fulfill(json({ id: 61, price: 5, status: 'ACTIVE', sellerName: 'dave', item: { id: 8, name: 'Wizard Gown' } })));
  await page.goto('/admin?tab=reported');
  await page.getByRole('textbox', { name: /Find a listing/ }).fill('https://skinbox.example/item/8?listing=61');
  const remove = page.getByRole('button', { name: /^Remove listing #61/ });
  await expect(remove).toBeVisible();
  // A busy machine: frames asked for from here on come only when let through.
  await page.evaluate(() => {
    const raf = window.requestAnimationFrame.bind(window), held = [];
    window.requestAnimationFrame = (f) => held.push(f);
    window.__frames = () => { window.requestAnimationFrame = raf; held.splice(0).forEach((f) => f(performance.now())); };
  });
  await remove.click();
  const box = page.locator('.reason-drawer textarea');
  await box.selectText();
  await page.evaluate(() => window.__frames());
  await page.keyboard.type('Fake item');
  await expect(box).toHaveValue('Fake item');
});

test('withdrawals that failed to load are not an empty queue', async ({ page }) => {
  await staff(page, 'ADMIN');
  await page.route('**/api/admin/withdrawals?**', (r) => r.fulfill(json({ message: 'down' }, 500)));
  await page.goto('/admin?tab=withdrawals');
  await expect(page.locator('#admin-tabpanel').getByRole('alert')).toContainText("Couldn't load withdrawals", { timeout: 15_000 });
  await expect(page.getByText('No pending withdrawals.')).toHaveCount(0);
});

test('flagging takes the listing number of a pasted link, not every digit in it', async ({ page }) => {
  await staff(page, 'CSR');
  await page.goto('/csr?tab=flag');
  const box = page.getByRole('textbox', { name: 'Listing ID' });
  await box.fill('https://skinbox.example/item/8?listing=61');
  await expect(box).toHaveValue('61');
  await box.fill('https://skinbox.example/item/8');
  await expect(box).toHaveValue('');
  await expect(page.locator('#csr-tabpanel').getByRole('alert')).toContainText('names an item, not one listing');
});

test('Escape closes the ban question and nothing is sent', async ({ page }) => {
  await staff(page, 'ADMIN');
  await page.route('**/api/admin/users?**', (r) => r.fulfill(json([{ id: 4, displayName: 'erin', steamId64: '76561198000000004', role: 'USER' }])));
  await page.route('**/api/admin/users', (r) => r.fulfill(json([{ id: 4, displayName: 'erin', steamId64: '76561198000000004', role: 'USER' }])));
  let banned = false;
  await page.route('**/users/4/ban', (r) => { banned = true; return r.fulfill(json({})); });
  await page.goto('/admin?tab=users');
  await page.getByRole('button', { name: 'Ban erin' }).click();
  const box = page.getByRole('dialog', { name: 'Ban erin' });
  await expect(box).toContainText('buyer refunded');
  await expect(box.getByRole('textbox')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ban erin' })).toBeFocused();
  expect(banned).toBe(false);
});
