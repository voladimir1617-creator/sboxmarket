// @ts-check
const { test, expect } = require('@playwright/test');

/** Steam prices on a page that stays open, and the percentages made from
 *  them. The Steam fields are stubbed onto real items; nothing talks to Steam. */

const fresh = (price) => ({
  steamPrice: price, steamReference: price, steamLowest: price, steamMedian: price,
  steamUpdatedAt: Date.now(), steamStatus: 'PRICED', steamStale: false
});

/** @returns a function that changes what every later answer says */
async function stub(page, first) {
  let over = first;
  const patch = (o) => {
    if (Array.isArray(o)) o.forEach(patch);
    else if (o && typeof o === 'object') {
      if ('steamStatus' in o) Object.assign(o, over(o));
      Object.values(o).forEach(patch);
    }
    return o;
  };
  await page.route(/\/api\/(items|listings)(\/|\?|$)/, async (route) => {
    try {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: patch(await res.json()) });
    } catch (_) { await route.abort().catch(() => {}); }
  });
  return (next) => { over = next; };
}

test('a Steam price that arrives while the item page is open shows there', async ({ page }) => {
  await page.clock.install();
  const change = await stub(page, () => fresh(100));
  await page.goto('/item/3');
  const box = page.locator('.item-steam');
  await expect(box).toContainText('Steam $100.00', { timeout: 20_000 });
  await expect(box.locator('.grid-discount')).toBeVisible();

  change(() => fresh(50));
  await page.clock.runFor(31_000);
  await expect(box).toContainText('Steam $50.00');

  // Out of date: the saving goes with the price it was measured against.
  change(() => ({ ...fresh(50), steamPrice: null, steamStale: true, steamUpdatedAt: Date.now() - 20 * 3_600_000 }));
  await page.clock.runFor(31_000);
  await expect(box).toContainText('Last Steam price $50.00');
  await expect(box.locator('.grid-discount')).toHaveCount(0);
});

test('a discount is never rounded up past what the filters count, nor to 100%', async ({ page }) => {
  await page.goto('/faq');
  const pct = await page.evaluate(async () => {
    const { discountPct } = await import('/js/utils.js');
    return [[9.05, 10], [9, 10], [8, 10], [0.01, 10], [9.99, 10], [10, 10], [0.07, 0.1], [5, null], [5, 0]].map(([p, s]) => discountPct(p, s));
  });
  expect(pct).toEqual([9, 10, 20, 99, 0, 0, 30, 0, 0]);
});

test('a 30-day rise past the server\'s cap reads as 99% or more', async ({ page }) => {
  await stub(page, () => ({ ...fresh(100), trendPercent: 99 }));
  await page.goto('/market');
  await page.getByRole('button', { name: 'Table view' }).click({ timeout: 20_000 });
  await expect(page.locator('.trend.up').first()).toHaveText('▲ 99%+', { timeout: 20_000 });
});

test('an unlisted item keeps its last Steam price as an estimate, with its age', async ({ page }) => {
  const json = (body) => (r) => r.fulfill({ json: body });
  await page.route('**/api/**', json({}));
  await page.route('**/api/auth/steam/me', json({ id: 1, steamId64: '76561202255232729', displayName: 'Owner', signedIn: true, sessionEpoch: 0 }));
  await page.route('**/api/listings/inventory', json([{ id: 7, price: 70, status: 'SOLD', listingType: 'BUY_NOW',
    item: { id: 9, name: 'Quiet Helmet', category: 'Hats', rarity: 'Limited', lowestPrice: 0, ...fresh(76),
      steamPrice: null, steamStale: true, steamUpdatedAt: Date.now() - 20 * 3_600_000 } }]));
  await page.goto('/sell?source=internal');
  const floor = page.locator('.inventory-floor').first();
  await expect(floor).toHaveText('Est. $76.00', { timeout: 20_000 });
  await expect(floor).toHaveAttribute('title', /Last Steam price \$76\.00, 20h ago/);
  await expect(page.locator('.sell-summary')).toContainText('$76.00 est. value');
});

test('the saving in an open cart follows the Steam price', async ({ page }) => {
  await page.clock.install();
  const change = await stub(page, () => fresh(100));
  // A real listing: the cart drops rows the server no longer knows.
  const l = (await (await page.request.get('/api/listings?sort=price_asc')).json()).find(x => x.listingType === 'BUY_NOW');
  await page.addInitScript((row) => localStorage.setItem('sb_cart', JSON.stringify([row])),
    { id: l.id, name: l.item.name, price: Number(l.price), sellerName: 'seller', itemId: l.item.id });
  const less = (steam) => `$${(steam - Number(l.price)).toFixed(2)}`;
  await page.goto('/cart');
  const saving = page.locator('.cart-summary-savings');
  await expect(saving).toContainText(less(100), { timeout: 20_000 });
  change(() => fresh(50));
  await page.clock.runFor(61_000);
  await expect(saving).toContainText(less(50));
});
