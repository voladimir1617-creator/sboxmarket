// @ts-check
// My Stall opens on the listings: one toolbar, slow ones behind a chip, the
// tick box on its picture, and new prices shown before they are saved. On
// Sell, the prices of several items are not squeezed into a slot.
const { test, expect } = require('@playwright/test');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true,
  email: 'me@example.com', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const DAY = 86_400_000;
const LONG = 'Founders Edition Reinforced Tactical Welding Helmet With Tinted Visor (2026)';

async function signedIn(page) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 0 })));
}
const row = (id, more = {}) => ({ id, price: 10, status: 'ACTIVE', listingType: 'BUY_NOW', sellerUserId: 1, listedAt: Date.now(), ...more,
  item: { id: 1000 + id, name: more.name || `Skin ${id}`, category: 'Hats', lowestPrice: 0 } });
async function stall(page, rows) {
  await signedIn(page);
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json(rows)));
  await page.route(/\/api\/(offers\/incoming|listings\/my-stall\/pending-escrow)/, (r) => r.fulfill(json([])));
  await page.goto('/me/stall');
  await expect(page.locator('.stall-row').first()).toBeVisible({ timeout: 20_000 });
}
const many = () => Array.from({ length: 25 }, (_, i) => row(i + 1, {
  ...(i === 0 ? { name: LONG, price: 15600 } : {}), ...(i === 4 ? { listingType: 'AUCTION', expiresAt: Date.now() + DAY } : {}),
  ...(i === 5 ? { hidden: true } : {}), ...(i > 20 ? { listedAt: Date.now() - 20 * DAY } : {}) }));

for (const [width, height, most] of [[320, 640, 440], [390, 844, 430], [768, 1024, 480], [1440, 900, 380]]) {
  test(`the first listing is near the top, with every tool in its row, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await stall(page, many());
    const first = page.locator('.stall-row').first();
    await expect(page.getByRole('button', { name: 'Slow 4' })).toBeVisible();
    expect((await first.boundingBox())?.y).toBeLessThan(most);
    // Search and Select share a line.
    const mid = async (l) => { const b = await l.boundingBox(); return b.y + b.height / 2; };
    expect(Math.abs(await mid(page.getByRole('searchbox', { name: 'Search your listings' })) - await mid(page.getByTestId('stall-select-all')))).toBeLessThan(4);
    // The tick box is inside its picture, however tall the row is.
    const pic = await first.locator('.item-thumb').boundingBox();
    const tick = await first.locator('.sell-bulk-check').evaluate((e) => {
      const r = e.getBoundingClientRect(), s = 12; return { x: r.x + r.width / 2 - s, y: r.y + r.height / 2 - s, end: r.y + r.height / 2 + s }; });
    expect(tick.x).toBeGreaterThanOrEqual(pic.x - 1);
    expect(tick.y).toBeGreaterThanOrEqual(pic.y - 1);
    expect(tick.end).toBeLessThanOrEqual(pic.y + pic.height + 1);
    await first.locator('.sell-bulk-check').click();
    const bar = page.getByTestId('stall-bulk-bar');
    const tops = await bar.locator('.btn:not(.sell-bulk-clear)').evaluateAll((all) => all.map((b) => Math.round(b.getBoundingClientRect().y)));
    expect(new Set(tops).size).toBe(1);
    expect(await bar.evaluate((e) => e.offsetHeight)).toBeLessThan(155);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await bar.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(bar).toHaveCount(0);
  });
}

test('the Slow chip shows only the slow ones and says what makes them slow', async ({ page }) => {
  await stall(page, [row(1), row(2, { listedAt: Date.now() - 20 * DAY })]);
  await expect(page.getByText(/Over|nobody watching/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Slow 1' }).click();
  await expect(page.locator('.stall-row')).toHaveCount(1);
  await expect(page.locator('.stall-row')).toContainText('Skin 2');
  await expect(page.getByTestId('stall-slow')).toContainText('over 14 days, with no offers and nobody watching');
});

test('new prices are shown before they are saved, and one that stays says why', async ({ page }) => {
  await stall(page, [row(1, { name: 'Pirate Hook', price: 0.67 }), row(2, { name: 'Wizard Beard', price: 2.25 }), row(3, { name: 'Banana Slippers', price: 0.01 }),
    row(4, { name: 'Bid Hat', listingType: 'AUCTION', expiresAt: Date.now() + DAY })]);
  const sent = [];
  await page.route('**/api/listings/my-stall/bulk-adjust', (r) => { sent.push(r.request().postDataJSON());
    return r.fulfill(json({ touched: 2, skipped: 1, kept: [{ listingId: 3, reason: 'LOWEST' }] })); });
  for (const i of [1, 2, 3]) await page.locator(`.stall-row[data-listing-id="${i}"] .sell-bulk-check`).click();
  await page.getByTestId('stall-bulk-bar').getByRole('button', { name: 'Change prices' }).click();
  const box = page.getByRole('dialog', { name: 'Change 3 prices' });
  await box.getByRole('button', { name: '-10%' }).click();
  const rows = page.getByTestId('adjust-preview').locator('li');
  await expect(rows).toHaveText([/^Banana SlippersStays: the lowest price allowed.*\$0\.01$/, /^Pirate Hook.*\$0\.67.*\$0\.60$/, /^Wizard Beard.*\$2\.25.*\$2\.03$/]);
  await box.getByRole('button', { name: '-10% to 2' }).click();
  await expect(page.getByText('Discounted 10% across 2 listings. 1 kept its price (Banana Slippers: the lowest price allowed).')).toBeVisible();
  expect(sent).toEqual([{ percent: -10, listingIds: [1, 2, 3] }]);
});

test('when no price can move there is nothing to apply', async ({ page }) => {
  await stall(page, [row(1, { price: 0.01 }), row(2, { price: 0.02 })]);
  await page.getByRole('button', { name: 'Bulk price adjust' }).click();
  const box = page.getByRole('dialog', { name: 'Bulk price adjust' });
  await box.getByRole('button', { name: '-10%' }).click();
  await expect(box).toContainText('No price would change.');
  await expect(box.getByRole('button', { name: '-10% to 0' })).toBeDisabled();
});

for (const [width, height, seen] of [[390, 844, 8], [320, 640, 4]]) {
  test(`the prices of ten items get the screen on a phone, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await signedIn(page);
    await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ count: 10, assetCount: 10, lastSyncedAt: Date.now(),
      items: Array.from({ length: 10 }, (_, k) => { const id = String(1001 + k); return { assetId: id, assetIds: [id], quantity: 1, name: 'Skin ' + (k + 1), type: 'Hat',
        iconUrl: null, tradable: true, marketable: true, category: 'Hats', rarity: 'Standard', catalogueId: 1001 + k, suggestedPrice: 5, steamPrice: null,
        listedCount: 0, listableQuantity: 1, listableAssetIds: [id], unlistableReason: null }; }) })));
    await page.goto('/sell');
    await page.getByTestId('bulk-select-more').click();
    const bar = page.locator('.sell-bulk-bar');
    await bar.getByRole('button', { name: 'Edit prices' }).click();
    const list = page.getByRole('group', { name: 'Price of each item' });
    // No slot of its own to scroll in, and the button to list stays in reach.
    expect(await list.evaluate((e) => e.scrollHeight - e.clientHeight)).toBe(0);
    const go = bar.getByRole('button', { name: 'List 10 items' });
    const under = async () => { const g = await go.boundingBox(); return list.locator('input').evaluateAll((all, y) => all.filter((i) => { const r = i.getBoundingClientRect(); return r.top > 70 && r.bottom < y; }).length, g.y); };
    expect(await under()).toBeGreaterThanOrEqual(seen);
    await page.getByLabel('Price for Skin 10 in USD').fill('9');
    await expect(page.getByLabel('Price for Skin 10 in USD')).toBeInViewport({ ratio: 1 });
    await expect(go).toBeInViewport({ ratio: 1 });
    await expect(page.locator('.app-back-to-top')).toBeHidden();
    await bar.getByRole('button', { name: 'Done' }).click();
    await expect(list).toHaveCount(0);
    await expect(bar).toContainText('You receive $52.92 if all sell');
  });
}

test('with a mouse the tick box comes with the pointer, and all stay once one is ticked', async ({ page }) => {
  await stall(page, [row(1), row(2), row(3)]);
  const seen = () => page.locator('.stall-list .sell-bulk-check').evaluateAll((all) => all.map((e) => getComputedStyle(e).opacity).join(''));
  await page.mouse.move(2, 2);
  await expect.poll(seen).toBe('000');
  await page.locator('.stall-row').nth(1).hover();
  await expect.poll(seen).toBe('010');
  await page.locator('.stall-row .sell-bulk-check').nth(1).click();
  await page.mouse.move(2, 2);
  await expect.poll(seen).toBe('111');
});

test('listings with an offer have a chip, and buyer demand is said on the rows alone', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/offers/best-per-listing', (r) => r.fulfill(json({ 2: { count: 1, bestAmount: 8 } })));
  await page.route('**/api/buy-orders/count/bulk*', (r) => r.fulfill(json({ 1001: { count: 1, bestBid: 5 } })));
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([row(1), row(2), row(3)])));
  await page.goto('/me/stall');
  await expect(page.locator('.stall-row').first()).toContainText('1 buy order');
  await expect(page.locator('.dk-note')).toHaveCount(0);
  await page.getByRole('button', { name: 'With offers 1' }).click();
  await expect(page.locator('.stall-row')).toHaveCount(1);
  await expect(page.locator('.stall-row')).toContainText('Best offer $8.00');
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('tick boxes come with Select and go with Clear', async ({ page }) => {
    await stall(page, [row(1), row(2), row(3)]);
    const boxes = page.locator('.stall-list .sell-bulk-check'), bar = page.getByTestId('stall-bulk-bar');
    await expect(boxes).toHaveCount(0);
    await page.getByRole('button', { name: 'Select', exact: true }).tap();
    await expect(boxes).toHaveCount(3);
    await expect(bar).toContainText('Tick the listings to change');
    await expect(page.getByTestId('stall-select-all')).toBeFocused();
    await boxes.first().tap();
    await expect(bar).toContainText('1 selected');
    await bar.getByRole('button', { name: 'Clear', exact: true }).tap();
    await expect(boxes).toHaveCount(0);
    await expect(bar).toHaveCount(0);
  });

  test('Away Mode is under More while off, and in sight while on', async ({ page }) => {
    await stall(page, [row(1), row(2)]);
    let sent = null;
    await page.route('**/api/listings/away', (r) => { if (r.request().method() !== 'GET') sent = r.request().method(); return r.fulfill(json({ hidden: true, until: null })); });
    const more = page.locator('.stall-filters summary');
    await expect(page.getByRole('switch', { name: /Away mode/ })).toBeHidden();
    await more.tap();
    await expect(page.getByRole('button', { name: 'Share stall' })).toBeVisible();
    await page.getByRole('button', { name: 'Turn on Away Mode' }).tap();
    await expect(page.getByRole('switch', { name: /Away mode/ })).toBeChecked();
    await expect(page.getByText('Away Mode — all listings hidden')).toBeVisible();
    expect(sent).not.toBeNull();
    await more.tap();
    await expect(page.getByRole('button', { name: 'Turn on Away Mode' })).toHaveCount(0);
  });

  test('sales waiting to be sent stand first, above the money', async ({ page }) => {
    await signedIn(page);
    await page.route('**/api/profile/pending-actions', (r) => r.fulfill(json({ sellerTrades: 1 })));
    await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([row(1)])));
    await page.goto('/me/stall');
    const note = await page.getByTestId('stall-to-send').boundingBox(), money = await page.getByTestId('seller-payouts').boundingBox();
    expect(note.y).toBeLessThan(money.y);
  });
});
