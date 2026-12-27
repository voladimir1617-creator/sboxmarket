// @ts-check
// My Stall > Sold and Analytics keep their figures in line and whole, and the
// Loadout Lab's cards arrive where their placeholders stood.
const { test, expect } = require('@playwright/test');
const { gate } = require('./steady');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const DAY = 86400000;

async function stall(page, width) {
  await page.setViewportSize({ width, height: 900 });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([])));
  await page.route('**/api/listings/my-stall/sold*', (r) => r.fulfill(json(
    [['Scientist Gloves', 64.75], ['Pink Scientist Gloves', 12480.5]].map(([name, price], i) => ({
      id: i + 1, price, status: 'SOLD', soldAt: Date.now() - 41 * DAY, item: { id: i + 1, name, category: 'Gloves' } })))));
  await page.route('**/api/listings/my-stall/analytics', (r) => r.fulfill(json(
    [['Wizard Hat', '/img/x.png', 15250, 15248.6], ['Denim Jeans', null, 1899, 1892.19]].map(([itemName, imageUrl, price, floorDelta], i) => ({
      listingId: i + 1, itemId: i + 1, itemName, imageUrl, price, floorDelta, category: 'Hats', itemRarity: 'Standard', viewCount: 3, itemSales30d: 1 })))));
  await page.route('**/img/x.png*', (r) => r.fulfill({ contentType: 'image/png', body: PNG }));
}
const mid = (b) => b.y + b.height / 2;

for (const width of [390, 768, 1440]) {
  test(`a sold row's price stands beside its picture, its name whole, at ${width}`, async ({ page }) => {
    await stall(page, width);
    await page.goto('/me/stall/sold');
    const row = page.locator('.recent-sales-row').filter({ hasText: '$12,480.50' });
    await expect(row).toBeVisible();
    const thumb = await row.locator('.item-thumb').boundingBox();
    const price = await row.locator('.recent-sales-price').boundingBox();
    expect(Math.abs(mid(thumb) - mid(price))).toBeLessThan(4);
    const time = await row.locator('.recent-sales-time').boundingBox();
    expect(time.y).toBeGreaterThanOrEqual(thumb.y - 1);
    expect(time.y + time.height).toBeLessThanOrEqual(thumb.y + thumb.height + 1);
    expect(await row.locator('.sold-name').evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  });

  test(`analytics prices stay on one line and names line up at ${width}`, async ({ page }) => {
    await stall(page, width);
    await page.goto('/me/stall/analytics');
    await expect(page.locator('.an-name')).toHaveCount(2);
    const x = await page.locator('.an-name').evaluateAll((n) => n.map((e) => Math.round(e.getBoundingClientRect().x)));
    expect(x[0]).toBe(x[1]);
    const broken = await page.locator('.an-row:not(.an-head) .an-num').evaluateAll((n) => n.filter((e) => {
      const g = document.createRange(); g.selectNodeContents(e); return new Set([...g.getClientRects()].map((r) => Math.round(r.y))).size > 1;
    }).map((e) => e.textContent));
    expect(broken).toEqual([]);
  });
}

const loadout = (id, favorites, totalValue) => ({ id, name: 'Set ' + id, ownerName: 'A very long builder name ' + id, favorites, totalValue, filledSlots: 8,
  visibility: 'PUBLIC', previewItems: ['Hats', 'Jackets', 'Shirts', 'Pants'].map((slot) => ({ slot, itemName: slot })) });

for (const width of [390, 768]) {
  test(`loadout cards arrive without a jump, the copy button clear of the text, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      window.__moved = 0;
      new PerformanceObserver((l) => l.getEntries().forEach((e) => {
        if (e.sources.some((s) => s.node && s.node.closest && s.node.closest('.loadout-list, .loadout-loading'))) window.__moved += e.value;
      })).observe({ type: 'layout-shift', buffered: true });
    });
    const cards = gate();
    await page.route('**/api/loadouts/discover*', async (r) => {
      await cards.wait;
      // Most liked first, so ids 1 to 3 are not in their own places.
      await r.fulfill(json([loadout(4, 6, 6.25), loadout(3, 5, 1103.21), loadout(1, 4, 9), loadout(2, 3, 12)]));
    });
    await page.goto('/loadout');
    await expect(page.locator('.loadout-loading')).toBeVisible();
    cards.open();
    await expect(page.locator('.loadout-card')).toHaveCount(4);
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => window.__moved)).toBeLessThan(0.02);
    const over = await page.locator('.loadout-card').evaluateAll((cards) => cards.filter((c) => {
      const icon = c.querySelector('.loadout-card-share').firstElementChild.getBoundingClientRect();
      return [...c.querySelectorAll('.loadout-card-meta > span, .loadout-card-owner')].some((t) => {
        const g = document.createRange(); g.selectNodeContents(t);
        return [...g.getClientRects()].some((r) => r.right > icon.left && r.left < icon.right && r.bottom > icon.top + 1 && r.top < icon.bottom - 1);
      });
    }).length);
    expect(over).toBe(0);
  });
}

test('the status page lists its services from the start, so its footer stays put', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const checks = gate();
  await page.route('**/api/**', async (r) => { await checks.wait; await r.fulfill(json({})); });
  await page.goto('/status.html');
  const foot = page.locator('.status-foot').first();
  await expect(page.locator('.status-row')).toHaveCount(7);
  await expect(page.locator('.status-row-badge').first()).toHaveText('CHECKING');
  const before = (await foot.boundingBox())?.y;
  checks.open();
  await expect(page.locator('.status-row-badge').first()).toHaveText('OPERATIONAL');
  expect(Math.abs(((await foot.boundingBox())?.y || 0) - (before || 0))).toBeLessThan(2);
});
