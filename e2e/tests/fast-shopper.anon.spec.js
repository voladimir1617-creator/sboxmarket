// @ts-check
const { test, expect } = require('@playwright/test');

// The server allows about 40 /api/items/* reads per 10 s. Someone opening one
// item after another reaches that; the pages must still open, and must not
// spend the allowance on questions already answered.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
});

test('a refused price-history read does not hold back the price and Buy', async ({ page }) => {
  let n = 0;
  await page.route('**/api/items/9/history', (r) => (++n === 1
    ? r.fulfill({ status: 429, headers: { 'Retry-After': '6' }, contentType: 'application/json', body: '{"code":"RATE_LIMITED"}' })
    : r.fulfill({ contentType: 'application/json', body: JSON.stringify([5, 6, 7].map((price, i) => ({ id: i, price, volume: 1, recordedAt: Date.now() - (60 - i * 25) * 86_400_000 }))) })));
  await page.goto('/item/9');
  await expect(page.locator('h1.modal-name')).toBeVisible({ timeout: 4000 });
  // Still being asked: not "no sales", and not a failure.
  await expect(page.locator('.chart-empty')).toHaveText('Loading price history…');
  // Then the chart arrives, still on its default range.
  await expect(page.locator('.chart-empty')).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByRole('button', { name: 'Show 1M price history' })).toHaveAttribute('aria-pressed', 'true');
  expect(n).toBe(2);
});

test('a price-history read that fails late says so', async ({ page }) => {
  await page.route('**/api/items/9/history', async (r) => {
    await new Promise((ok) => setTimeout(ok, 2500));
    await r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }).catch(() => {});
  });
  await page.goto('/item/9');
  await expect(page.locator('.chart-empty')).toHaveText('Loading price history…');
  await expect(page.locator('.chart-empty')).toContainText('could not be loaded', { timeout: 6000 });
});

test('walking through items does not ask again about items and rules just read', async ({ page }) => {
  const asked = [];
  page.on('request', (r) => { const u = new URL(r.url()); if (/^\/api\/(items\/batch|listings\/delivery-policy)$/.test(u.pathname)) asked.push(u.pathname + u.search); });
  await page.goto('/market');
  const cards = page.locator('a[href^="/item/"]');
  await expect(cards.nth(3)).toBeVisible();
  const hrefs = [...new Set(await cards.evaluateAll((as) => as.map((a) => a.getAttribute('href'))))].slice(0, 3);
  for (const href of hrefs) {
    await page.locator(`a[href="${href}"]`).first().click();
    await expect(page.locator('h1.modal-name')).toBeVisible();
    await page.waitForTimeout(400);
    await page.goBack();
  }
  expect(asked.filter((u) => u.includes('batch'))).toEqual([]);
  expect(asked.filter((u) => u.includes('delivery-policy'))).toHaveLength(1);
});

test('a remembered item that left the catalogue is still dropped, even when it is the only other one', async ({ page }) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem('sb_recently_viewed')) localStorage.setItem('sb_recently_viewed', JSON.stringify([{ id: 999999, name: 'Gone Hat', viewedAt: 1 }]));
  });
  await page.goto('/item/9');
  await expect(page.locator('h1.modal-name')).toBeVisible();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('sb_recently_viewed') || '[]').map((x) => x.id))).toEqual([9]);
});

/** The page has kept one height for a second and a half (a server just started draws its rails late). */
const steady = (page) => page.evaluate(async () => {
  for (let h = -1, since = 0; performance.now() - since < 1500;) {
    if (document.documentElement.scrollHeight !== h) { h = document.documentElement.scrollHeight; since = performance.now(); }
    await new Promise((ok) => setTimeout(ok, 50));
  }
});

test('Back to a scrolled item page keeps the place when the price history is slow', async ({ page }) => {
  let n = 0;
  await page.route('**/api/items/9/history', async (r) => {
    if (++n > 1) await new Promise((ok) => setTimeout(ok, 2500));
    await r.fulfill({ contentType: 'application/json', body: JSON.stringify([5, 6, 7].map((price, i) => ({ id: i, price, volume: 1, recordedAt: Date.now() - (60 - i * 25) * 86_400_000 }))) }).catch(() => {});
  });
  await page.goto('/item/9');
  const card = page.getByTestId('similar-offers').locator('a.similar-card').first();
  // Every rail in first: one drawn later would move the place measured here.
  await expect(card).toBeVisible({ timeout: 10_000 });
  await steady(page);
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const before = (await card.boundingBox())?.y ?? 0;
  await card.click();
  await expect(page).not.toHaveURL(/\/item\/9$/);
  await expect(page.locator('h1.modal-name')).toBeVisible();
  await page.goBack();
  await expect(card).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(3500);
  expect(Math.abs(((await card.boundingBox())?.y ?? 9999) - before)).toBeLessThan(40);
});
