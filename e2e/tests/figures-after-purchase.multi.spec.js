// @ts-check
const { test, expect } = require('@playwright/test');

/** Counts and prices a shopper reads on one page must match the next one,
 *  straight after a purchase and without waiting for a sweep or a cache. */

const dbRow = (page, name) => page.locator('tr', { hasText: name }).first();

test('the Database counts a copy out as soon as it is bought', async ({ page }) => {
  // Player 5 buys one of SkinBox's own copies, after the signed-out tests:
  // those count on the seeded listings, and on players 3 and 4 being untouched.
  await page.goto('/api/auth/steam/dev-login?userId=5&next=/market');
  const api = async (method, path, body) => page.evaluate(async ([m, p, b]) => {
    const csrf = document.cookie.split('; ').find(c => /csrf/i.test(c.split('=')[0]));
    const r = await fetch('/api' + p, { method: m, cache: 'no-store', body: b ? JSON.stringify(b) : undefined,
      headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf.split('=').slice(1).join('=')) } : {}) } });
    return { status: r.status, body: await r.json() };
  }, [method, path, body]);
  const steamId = (await api('GET', '/auth/steam/me')).body.steamId64;
  const url = `https://steamcommunity.com/tradeoffer/new/?partner=${BigInt(steamId) - 76561197960265728n}&token=E2eSetup1`;
  expect((await api('PUT', '/profile/trade-url', { tradeUrl: url })).status).toBe(200);
  await api('POST', '/wallet/deposit', { amount: 100 });
  const all = (await api('GET', '/listings?limit=99&offset=0')).body.items.filter(l => l.listingType === 'BUY_NOW');
  const rows = all.filter(l => l.sellerUserId == null && Number(l.price) < 90);
  const pick = rows.find(l => all.filter(o => o.item.id === l.item.id).length > 1 && all.every(o => o.item.id !== l.item.id || Number(o.price) >= Number(l.price)));
  const name = pick.item.name;
  const live = async () => {
    const all = (await api('GET', `/listings/item/${pick.item.id}`)).body;
    const asks = all.filter(l => l.listingType !== 'AUCTION').map(l => Number(l.price));
    return { count: all.length, floor: '$' + Math.min(...asks).toFixed(2) };
  };

  await page.goto('/db?q=' + encodeURIComponent(name));
  const before = await live();
  await expect(dbRow(page, name)).toContainText(before.floor);

  const bought = await api('POST', `/listings/${pick.id}/buy`, { expectedPrice: String(pick.price) });
  expect(bought.status, JSON.stringify(bought.body)).toBe(200);
  const after = await live();
  expect(after.count).toBe(before.count - 1);

  await page.goto('/market');
  await page.goto('/db?q=' + encodeURIComponent(name));
  await expect(dbRow(page, name)).toContainText(after.floor);
  await expect(dbRow(page, name).locator('td.db-mono').first()).toHaveText(String(after.count));
  await page.goto('/item/' + pick.item.id);
  await expect(page.locator('.item-price')).toContainText(after.floor);
});
