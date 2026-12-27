// @ts-check
const { test, expect } = require('@playwright/test');

/** What the pages say for each state of a Steam price: fresh, out of date,
 *  only an ask, not sold there, never asked. The Steam fields are stubbed onto
 *  a real item; nothing here talks to Steam. */

const HOUR = 3_600_000;
const quote = (over) => ({
  steamPrice: null, steamReference: null, steamLowest: null, steamMedian: null, steamVolume: null,
  steamUpdatedAt: null, steamStatus: null, steamStale: true, trendPercent: 0, ...over
});
const STATES = {
  fresh:   () => quote({ steamPrice: 100, steamReference: 100, steamLowest: 110, steamMedian: 100, steamUpdatedAt: Date.now() - 300_000, steamStatus: 'PRICED', steamStale: false }),
  stale:   () => quote({ steamReference: 100, steamLowest: 110, steamMedian: 100, steamUpdatedAt: Date.now() - 20 * HOUR, steamStatus: 'PRICED' }),
  ask:     () => quote({ steamLowest: 100, steamUpdatedAt: Date.now() - 300_000, steamStatus: 'ASK_ONLY', steamStale: false }),
  missing: () => quote({ steamUpdatedAt: Date.now() - 300_000, steamStatus: 'NOT_LISTED', steamStale: false }),
  never:   () => quote({})
};
const NOTE = {
  fresh: 'Steam $100.00 · updated 5m ago', stale: 'Last Steam price $100.00, 20h ago',
  ask: 'Steam ask $100.00, no recent sales · checked 5m ago',
  missing: 'Not for sale on the Steam Market', never: 'No Steam price yet'
};

async function stubSteam(page, state) {
  const patch = (o) => {
    if (Array.isArray(o)) o.forEach(patch);
    else if (o && typeof o === 'object') {
      if ('steamStatus' in o) Object.assign(o, STATES[state]());
      Object.values(o).forEach(patch);
    }
    return o;
  };
  await page.route(/\/api\/(items|listings)(\/|\?|$)/, async (route) => {
    // A request still open when the test moves to the next page has no answer.
    try {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: patch(await res.json()) });
    } catch (_) { await route.abort().catch(() => {}); }
  });
}

for (const state of Object.keys(STATES)) {
  test(`market and item page tell the truth about a ${state} Steam price`, async ({ page }) => {
    await stubSteam(page, state);
    await page.goto('/market');
    await expect(page.locator('.grid-price').first()).toBeVisible({ timeout: 20_000 });
    const discounts = page.locator('.grid-price .grid-discount');
    if (state === 'fresh') await expect(discounts.first()).toBeVisible();
    else await expect(discounts).toHaveCount(0);

    await page.goto('/item/3');
    const box = page.locator('.item-steam');
    await expect(box).toContainText(NOTE[state], { timeout: 20_000 });
    await expect(box.locator('.grid-discount')).toHaveCount(state === 'fresh' ? 1 : 0);
    // Every copy with a price to buy at; an auction's bid is not one.
    const bids = page.locator('.listing-cost', { hasText: /top bid|opening bid/ });
    const copies = await page.locator('.listing-cost').count() - await bids.count();
    expect(copies).toBeGreaterThan(0);
    await expect(page.locator('.listing-cost-note.is-up')).toHaveCount(state === 'fresh' ? copies : 0);
    await expect(bids.locator('.listing-cost-note.is-up')).toHaveCount(0);
  });
}

const day = (n, over) => ({ utcDay: 1, recordedAt: Date.now() - n * 24 * HOUR, reference: null, lowest: null, median: null, volume: null, ...over });
const stubHistory = (page, rows) => page.route('**/api/items/*/steam-history', (r) => r.fulfill({ json: rows }));

test('days with only an ask are not drawn as a Steam price', async ({ page }) => {
  await stubHistory(page, [day(3, { reference: 1, lowest: 1.2 }), day(2, { lowest: 80 }), day(1, { reference: 1.1, lowest: 1.2 })]);
  await page.goto('/item/3');
  const box = page.getByTestId('steam-history');
  await expect(box.getByRole('heading')).toHaveText('Steam Market price', { timeout: 20_000 });
  await expect(box).not.toContainText('$80');
});

test('an item that only ever had asks is charted as asking prices', async ({ page }) => {
  await stubHistory(page, [day(2, { lowest: 80 }), day(1, { lowest: 82 })]);
  await page.goto('/item/3');
  await expect(page.getByTestId('steam-history').getByRole('heading')).toHaveText('Steam asking price', { timeout: 20_000 });
});

test('a seller is told when the price is far below Steam', async ({ page }) => {
  const json = (body) => (r) => r.fulfill({ json: body });
  await page.route('**/api/**', json({}));
  await page.route('**/api/auth/steam/me', json({ id: 1, steamId64: '76561202255232729', displayName: 'Seller', signedIn: true, sessionEpoch: 0 }));
  await page.route('**/api/steam/inventory', json({ items: [{ assetId: '9', assetIds: ['9'], quantity: 1, name: 'Hoodie', type: 'Jacket',
    tradable: true, marketable: true, category: 'Jackets', rarity: 'Limited', catalogueId: 9, suggestedPrice: 6.18, steamPrice: 16.67,
    listedCount: 0, listableQuantity: 1 }], count: 1, assetCount: 1, lastSyncedAt: Date.now(), steamId64: '76561202255232729' }));
  await page.route('**/api/items/*/recent-sales*', json([]));
  await page.route('**/api/listings/item/*', json([]));
  await page.goto('/sell');
  await page.locator('.inventory-item').first().click({ timeout: 20_000 });
  const note = page.getByTestId('sell-below-steam');
  await expect(note).toContainText('63% below the Steam market price ($16.67)');
  await page.locator('.price-suggest-chip', { hasText: 'Steam' }).click();
  await expect(note).toHaveCount(0);
});
