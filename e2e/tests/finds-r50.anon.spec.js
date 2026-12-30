// @ts-check
const { test, expect } = require('@playwright/test');

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const seen = (page) => page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });

test('finalising a deletion sends the confirmation the server asks for', async ({ page }) => {
  await seen(page);
  const sent = [];
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ id: 3, displayName: 'carol', role: 'ADMIN', signedIn: true, sessionEpoch: 0 })));
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
  await page.route('**/api/admin/users/deletion-requests', (r) => r.fulfill(json([{ id: 6, displayName: 'Leaver', deletionRequestedAt: Date.now(), balance: 0 }])));
  await page.route('**/api/admin/users/6/finalize-deletion', (r) => { sent.push(r.request().postDataJSON()); return r.fulfill(json({ id: 6, finalised: true })); });
  await page.goto('/admin?tab=deletions');
  await page.getByRole('button', { name: /^Finalise/ }).first().click({ timeout: 20_000 });
  await page.getByRole('alertdialog').getByRole('button', { name: 'Finalise deletion' }).click();
  await expect.poll(() => sent).toEqual([{ confirm: true }]);
});

test('a seller opened from the cart does not reload the page, and Back returns to the row', async ({ page }) => {
  await seen(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const rows = Array.from({ length: 12 }, (_, i) => ({ id: 9000 + i, itemId: 5, name: 'Hat ' + i, price: '5.00', thumb: null, sellerUserId: 2, sellerName: 'Shop' }));
  await page.route('**/api/**', (r) => (/\/api\/(listings|items|reviews|users|sellers)/.test(r.request().url()) ? r.continue() : r.fulfill(json({}))));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ id: 3, steamId64: '76561202255232729', displayName: 'Tester', signedIn: true, sessionEpoch: 0 })));
  await page.route(/\/api\/cart$/, (r) => r.fulfill(json(r.request().method() === 'GET' ? rows.map((x) => x.id) : {})));
  await page.route(/\/api\/listings\/check-active$/, (r) => r.fulfill(json(rows.map((x) => ({ id: x.id, active: true, price: 5 })))));
  await page.addInitScript((c) => { localStorage.setItem('sb_cart', JSON.stringify(c)); localStorage.setItem('sb_cart_synced:3', '1'); }, rows);
  await page.goto('/cart');
  const links = page.locator('.cart-id a');
  await expect(links).toHaveCount(12, { timeout: 20_000 });
  await links.nth(8).scrollIntoViewIfNeeded();
  const at = await page.evaluate(() => { window.__same = true; return window.scrollY; });
  expect(at).toBeGreaterThan(300);
  await links.nth(8).click();
  await expect(page).toHaveURL(/\/stall\/2/);
  expect(await page.evaluate(() => window.__same)).toBe(true);
  await page.goBack();
  await expect(links).toHaveCount(12);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(at - 60);
});

test('Back to a list that loads late lands where it was left, not in the footer', async ({ page }) => {
  await seen(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ id: 1, steamId64: '76561202255232729', displayName: 'Tester', signedIn: true, sessionEpoch: 0 })));
  await page.route('**/api/trades', async (r) => {
    await new Promise((ok) => setTimeout(ok, 700));
    await r.fulfill(json(Array.from({ length: 40 }, (_, i) => ({ id: i + 1, listingId: 100 + i, itemId: 5, state: 'VERIFIED', itemName: 'Hat ' + i,
      buyerUserId: 1, sellerUserId: 2, counterpartyName: 'Seller', price: 5, createdAt: Date.now() - i * 60_000 }))));
  });
  await page.goto('/profile/trades');
  await expect(page.getByText('Hat 12').first()).toBeAttached({ timeout: 20_000 });
  await page.evaluate(() => window.scrollTo(0, 1250));
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(1250);
  await page.evaluate(async () => (await import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => /\/js\/router\.js/.test(n)))).navigate('/faq'));
  await expect(page).toHaveURL(/\/faq/);
  await page.goBack();
  await expect(page.getByText('Hat 12').first()).toBeAttached({ timeout: 20_000 });
  await page.waitForTimeout(500);
  expect(Math.abs(await page.evaluate(() => window.scrollY) - 1250)).toBeLessThan(80);
});

test('the bottom menu leaves while a field is typed in, and comes back', async ({ page }) => {
  await seen(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/market');
  const menu = page.locator('.csfloat-mobile-nav');
  await expect(menu).toBeVisible({ timeout: 20_000 });
  const field = page.locator('input[type=search], input[type=text]').locator('visible=true').first();
  await field.focus();
  await expect(menu).toBeHidden();
  await field.blur();
  await expect(menu).toBeVisible();
});
