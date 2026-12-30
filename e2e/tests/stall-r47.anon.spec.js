// @ts-check
// My Stall: what still needs the seller stands first, away mode tells the
// truth, and a sale in dispute is not counted as his money.
const { test, expect } = require('@playwright/test');
const { questionText, answer } = require('./ask');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true,
  email: 'me@example.com', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const DAY = 86_400_000;
const item = (id, name = 'Hat ' + id) => ({ id, name, category: 'Hats', rarity: 'Standard' });

async function stall(page, { live = [], held = [], returning = [], sold = [] } = {}) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 0 })));
  await page.route('**/api/custody', (r) => r.fulfill(json({ custodial: true, mode: 'BOT_CUSTODY', holdHours: 192, acceptHours: 24 })));
  await page.route(/\/api\/listings\/my-stall(\?.*)?$/, (r) => r.fulfill(json(live)));
  await page.route(/\/api\/listings\/my-stall\/sold(\?.*)?$/, (r) => r.fulfill(json(sold)));
  await page.route('**/api/listings/my-stall/pending-escrow', (r) => r.fulfill(json(held)));
  await page.route('**/api/listings/my-stall/bot-custody', (r) => r.fulfill(json({ heldListingIds: live.map((l) => l.id), returning })));
}
const day = (page, ms) => page.evaluate((t) => new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }), ms);
const onHold = (id, at) => ({ listing: { id, price: 5, item: item(id) }, escrow: { custodyState: 'IN_TRADE_PROTECTION', inTradeProtection: true, offerSent: true,
  itemLeftSeller: true, protectedUntil: at, protectedUntilOn: 'Thu, Jan 7 (UTC)', message: 'Your listing goes live on Thu, Jan 7 (UTC), automatically.' } });
const toAccept = (id, by) => ({ listing: { id, price: 5, item: item(id) }, escrow: { custodyState: 'PENDING_DEPOSIT', offerSent: true, itemLeftSeller: false,
  acceptBy: by, message: 'Waiting for you.' } });

test('the offers to accept stand first with their deadline, the rest is one line per date', async ({ page }) => {
  const a = Date.now() + 8 * DAY, b = Date.now() + 9 * DAY;
  await stall(page, { held: [onHold(1, b), onHold(2, a), onHold(3, a), onHold(4, a), onHold(5, a), toAccept(6, Date.now() + DAY / 2)] });
  await page.goto('/me/stall');
  const panel = page.locator('.stall-held');
  await expect(panel.locator('.bot-offer-count')).toHaveText('1 to accept, 5 on hold', { timeout: 20_000 });
  await expect(panel.locator('.stall-held-row')).toHaveCount(1);
  await expect(panel.locator('.stall-held-row')).toContainText(/Hat 6.*Accept by .+, or the listing is cancelled\./);
  const folds = panel.getByTestId('bot-offer-fold');
  await expect(folds).toHaveCount(2);
  await expect(folds.nth(0)).toContainText(`4 items go on sale ${await day(page, a)}`);
  await expect(folds.nth(1)).toContainText(`1 item goes on sale ${await day(page, b)}`);
  await folds.nth(0).getByRole('button', { name: /^Show items/ }).click();
  await expect(panel.locator('.stall-held-row')).toHaveCount(5);
  await expect(panel).toContainText(`goes live on ${await day(page, a)}, automatically`);
  await expect(panel).not.toContainText('(UTC)');
  // Cancelling one that was never accepted says what happens to the offer.
  await panel.locator('.stall-held-row', { hasText: 'Hat 6' }).getByRole('button', { name: 'Cancel' }).click();
  expect(await questionText(page)).toContain('Our bot withdraws its Steam trade offer, so there is nothing to accept. The item stays in your Steam.');
});

test('items already back in Steam leave the count, and the offers to accept come first', async ({ page }) => {
  const back = (id) => ({ listingId: id, name: 'Hat ' + id, item: item(id), state: 'BACK', message: 'Back in your Steam inventory.' });
  await stall(page, { returning: [1, 2, 3, 4].map(back).concat(/** @type {any} */ ({ ...back(9), state: 'OFFER_SENT', message: 'Accept it in Steam.' })) });
  await page.goto('/me/stall');
  const panel = page.locator('.stall-returning');
  await expect(panel.locator('.bot-offer-count')).toHaveText('1 to accept', { timeout: 20_000 });
  await expect(panel.locator('.stall-returning-row')).toHaveCount(1);
  await expect(panel.locator('.bot-offer-row').first()).toContainText('Hat 9');
  await expect(panel.getByTestId('bot-offer-fold')).toContainText('4 items are back in your Steam');
});

test('away mode with nothing listed asks for a return date and does not claim to be on', async ({ page }) => {
  await stall(page);
  const sent = [];
  await page.route('**/api/listings/away', (r) => {
    if (r.request().method() === 'GET') return r.fulfill(json({ hidden: false, until: null }));
    const body = r.request().postDataJSON();
    sent.push(body);
    return r.fulfill(body.until ? json({ hidden: true, affected: 0, until: body.until })
      : json({ code: 'AWAY_NEEDS_DATE', message: 'You have nothing to hide right now, so Away Mode needs a return date to stay on.' }, 400));
  });
  await page.goto('/me/stall');
  const sw = page.getByRole('switch', { name: /Away mode/ });
  await sw.click({ timeout: 20_000 });
  await expect(page.getByText('Pick a return date, and what you list until then stays hidden.')).toBeVisible();
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByLabel('Stall return date')).toBeVisible();
  await page.getByRole('button', { name: 'Set', exact: true }).click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.stall-away-text')).toContainText('what you list stays hidden');
  expect(sent[1].until).toBeGreaterThan(Date.now());
});

test('a sale in dispute is marked and left out of the net', async ({ page }) => {
  const sale = (id, more) => ({ id, price: 15, status: 'SOLD', listingType: 'BUY_NOW', sellerUserId: 1, buyerUserId: 2, soldAt: Date.now() - 1000, item: item(id), ...more });
  await stall(page, { sold: [sale(1, { inDispute: true }), sale(2)] });
  await page.goto('/me/stall/sold');
  const rows = page.locator('.recent-sales-row');
  await expect(rows.filter({ hasText: 'Hat 1' })).toContainText('In dispute: $14.70 or a refund', { timeout: 20_000 });
  await expect(rows.filter({ hasText: 'Hat 2' })).toContainText('You get $14.70');
  const net = page.locator('.stall-rollup .admin-stat', { hasText: '30d net' });
  await expect(net.locator('.admin-stat-val')).toHaveText('$14.70');
  await expect(net).toContainText('$14.70 more in dispute');
});

test('the button that sends a live item back names it', async ({ page }) => {
  await stall(page, { live: [{ id: 7, price: 5, status: 'ACTIVE', listingType: 'BUY_NOW', sellerUserId: 1, listedAt: Date.now(), item: item(7) }] });
  await page.goto('/me/stall');
  await expect(page.getByRole('button', { name: 'Withdraw Hat 7 to Steam' })).toBeVisible({ timeout: 20_000 });
});

test('listing says how long the seller has to accept, and success carries no warning sign', async ({ page }) => {
  await stall(page);
  await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ count: 2, assetCount: 2, lastSyncedAt: Date.now(),
    items: [1, 2].map((i) => ({ assetId: String(i), assetIds: [String(i)], quantity: 1, name: 'Hat ' + i, type: 'Hat', iconUrl: null, tradable: true, marketable: true,
      category: 'Hats', rarity: 'Standard', catalogueId: i, suggestedPrice: 5, steamPrice: null, listedCount: 0, listableQuantity: 1, listableAssetIds: [String(i)], unlistableReason: null })) })));
  await page.route('**/api/steam/list-bulk', (r) => r.fulfill(json({ failed: [], ok: ['1', '2'].map((assetId) => ({ assetId, status: 'PENDING_ESCROW', escrowPending: true, depositOfferSent: true })) })));
  await page.goto('/sell');
  await expect(page.getByTestId('sell-deposit-steps')).toContainText('within 24 hours, or the listing is cancelled', { timeout: 20_000 });
  for (const n of [1, 2]) await page.getByRole('checkbox', { name: `Select Hat ${n} for bulk listing` }).check({ force: true });
  await page.getByRole('button', { name: 'List 2 items' }).click();
  expect(await answer(page, 'List 2 items')).toContain("Accept them all within 24 hours: a listing whose offer you don't accept is cancelled.");
  const toast = page.locator('.sale-toast', { hasText: 'accept every Steam trade offer from our bot within 24 hours' });
  await expect(toast).toBeVisible();
  await expect(toast).not.toHaveClass(/warn/);
});
