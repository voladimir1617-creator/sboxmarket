// @ts-check
// A link to one copy opens with that copy in front; what a seller sees after listing.
const { test, expect } = require('@playwright/test');
const { answer } = require('./ask');

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ME = { signedIn: true, id: 9, displayName: 'Me', sessionEpoch: 0, emailVerified: true, email: 'me@example.com',
  tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdefgh' };
const item = { id: 5, name: 'Copy Hat', rarity: 'Standard', category: 'Hats', lowestPrice: 2.34, steamPrice: 4, isListed: true, supply: 8 };
const copy = (id, price, more = {}) => ({ id, price, listingType: 'BUY_NOW', status: 'ACTIVE', sellerName: 'seller' + id, sellerUserId: 800 + id,
  listedAt: Date.now() - 9000, bidCount: 0, currentBid: null, expiresAt: null, item, ...more });
const auction = (id, price, more = {}) => copy(id, price, { listingType: 'AUCTION', expiresAt: Date.now() + 7200_000, ...more });

/** The item page with these copies on sale; `gone` answers for copies that are not. */
async function open(page, url, { me = null, listings, gone = {} }) {
  const state = { listings, gone };
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(me || { signedIn: false })));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: 500, currency: 'USD' })));
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/bids/stream/*', (r) => r.fulfill({ status: 200, contentType: 'text/event-stream', body: 'event: replaced\ndata: x\n\n' }));
  await page.route('**/api/bids/listing/*', (r) => r.fulfill(json([])));
  await page.route(/\/api\/listings\/\d+(\?|$)/, async (r) => {
    const l = state.gone[Number(new URL(r.request().url()).pathname.split('/').pop())];
    if (l && l.wait) await l.wait;
    return r.fulfill(l ? json(l) : json({ code: 'NOT_FOUND' }, 404));
  });
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json(state.listings)));
  await page.goto(url);
  return state;
}
const rail = (page) => page.locator('.item-panel');
const front = (page) => rail(page).locator('.item-price .modal-stat-val');
const note = (page) => page.getByTestId('ended-link-note');
const cheaper = (page) => page.getByTestId('cheaper-copy-note');

for (const width of [390, 1440]) {
  test(`a link to a dearer copy opens and sells that copy, ${width} wide`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await open(page, '/item/5?listing=62', { me: ME, listings: [copy(61, 2.34), copy(62, 2.6)] });
    await expect(front(page)).toHaveText('$2.60');
    await expect(cheaper(page)).toContainText('Another copy is cheaper: $2.34.');
    await expect(rail(page).locator('.seller-trust')).toContainText('seller62');
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await rail(page).getByRole('button', { name: 'Buy now · $2.60' }).click();
    const confirm = page.locator('.cart-confirm-panel');
    await expect(confirm.locator('.cart-confirm-total-amt')).toHaveText('$2.60');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await cheaper(page).getByRole('button', { name: 'Buy that one' }).click();
    await expect(confirm.locator('.cart-confirm-total-amt')).toHaveText('$2.34');
  });
}

test('without a link, or with one to the cheapest copy, nothing else is named', async ({ page }) => {
  await open(page, '/item/5', { listings: [copy(61, 2.34), copy(62, 2.6)] });
  await expect(front(page)).toHaveText('$2.34');
  await expect(cheaper(page)).toHaveCount(0);
  await page.goto('/item/5?listing=61');
  await expect(front(page)).toHaveText('$2.34');
  await expect(cheaper(page)).toHaveCount(0);
});

test('a link to an auction opens on its bid panel, with the copy for sale beside it', async ({ page }) => {
  const state = await open(page, '/item/5?listing=72', { me: ME, listings: [auction(71, 1), copy(61, 2.34), auction(72, 3)] });
  const panel = rail(page).locator('[data-auction-panel]');
  await expect(panel.locator('.auction-bid')).toHaveText('$3.00');
  await expect(page.getByText('Another copy, up for auction')).toHaveCount(0);
  await expect(page.locator('.item-rail-actions-buy')).toHaveCount(0);
  await expect(cheaper(page)).toContainText('Another copy is for sale at $2.34.');
  // Another auction picked there takes its place, and the panel stays put.
  await panel.getByRole('button', { name: /#71/ }).click();
  await expect(panel.locator('.auction-bid')).toHaveText('$1.00');
  await expect(page).toHaveURL(/listing=71$/);
  // It ends while the page is open: the result comes in the same place.
  state.gone[71] = { ...state.listings[0], status: 'SOLD', currentBid: 1.75, bidCount: 2 };
  state.listings = state.listings.slice(1);
  await page.reload();
  await expect(note(page)).toContainText('The auction you opened has ended at $1.75.');
  await expect(panel).toContainText('$1.75');
  await expect(cheaper(page)).toContainText('$2.34');
});

test('a link to a sold copy says so, and shows no other price before that is known', async ({ page }) => {
  let tell = () => {};
  const wait = new Promise((r) => { tell = () => r(undefined); });
  await open(page, '/item/5?listing=62', { listings: [copy(61, 2.34)], gone: { 62: copy(62, 2.6, { status: 'SOLD', wait }) } });
  await expect(rail(page).locator('.item-skel-price')).toBeVisible();
  await expect(rail(page).locator('.item-rail-actions-buy')).toHaveCount(0);
  tell();
  await expect(note(page)).toContainText('The copy you opened has been sold. The listings here are other copies.');
  await expect(front(page)).toHaveText('$2.34');
});

test('a copy taken down, or hidden from this viewer, is not called sold', async ({ page }) => {
  await open(page, '/item/5?listing=62', { listings: [copy(61, 2.34)], gone: { 62: copy(62, 2.6, { status: 'SOLD', unsold: true }) } });
  await expect(note(page)).toContainText('The copy you opened is no longer for sale.');
  await page.goto('/item/5?listing=63');
  await expect(note(page)).toContainText('The listing you opened is not available.');
  await expect(front(page)).toHaveText('$2.34');
});

test('your own link shows your price; hidden, it says buyers cannot see it', async ({ page }) => {
  const mine = copy(62, 2.6, { sellerUserId: 9 });
  const state = await open(page, '/item/5?listing=62', { me: ME, listings: [copy(61, 2.34), mine] });
  await expect(front(page)).toHaveText('$2.60');
  await expect(page.getByTestId('own-listing')).toContainText('This is your listing');
  await expect(page.getByTestId('own-listing').getByRole('button', { name: 'Buy the cheaper copy · $2.34' })).toBeVisible();
  await expect(cheaper(page)).toHaveCount(0);
  state.listings = [copy(61, 2.34)];
  state.gone[62] = { ...mine, hidden: true };
  await page.reload();
  await expect(note(page)).toContainText('The copy you opened is hidden from buyers.');
  await expect(note(page).getByRole('link', { name: 'My Stall' })).toHaveAttribute('href', '/me/stall');
});

const row = (n) => ({ assetId: String(n), assetIds: [String(n)], quantity: 1, name: 'Hat ' + n, type: 'Hat', iconUrl: null, tradable: true, marketable: true,
  category: 'Hats', rarity: 'Standard', catalogueId: n, suggestedPrice: 5, steamPrice: null, listedCount: 0, listableQuantity: 1,
  listableAssetIds: [String(n)], unlistableReason: null });
async function sell(page, count) {
  const state = { items: Array.from({ length: count }, (_, i) => row(i + 1)), sent: [] };
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 0 })));
  await page.route('**/api/listings/delivery-policy', (r) => r.fulfill(json({ sellerResponseDays: 3, buyerConfirmDays: 8, saleHoldDays: 8 })));
  await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ items: state.items, count: state.items.length, assetCount: state.items.length, lastSyncedAt: Date.now() })));
  await page.route(/\/api\/listings\/(my-stall|my-held|held|mine)/, (r) => r.fulfill(json([])));
  await page.route('**/api/steam/list-bulk', (r) => {
    const ids = r.request().postDataJSON().assetIds;
    state.sent.push(ids);
    state.items = state.items.filter((x) => !ids.includes(x.assetId));
    return r.fulfill(json({ ok: ids.map((assetId) => ({ assetId, listingId: 100 + Number(assetId), status: 'ACTIVE' })), failed: [] }));
  });
  return state;
}

test('more than 20 items: the page counts the rounds and offers the next 20', async ({ page }) => {
  const state = await sell(page, 42);
  await page.goto('/sell');
  const more = page.getByTestId('bulk-select-more');
  await expect(more).toHaveText('Select the first 20 of 42');
  await expect(page.getByTestId('bulk-rounds')).toHaveText('20 at a time: 3 rounds');
  for (const next of ['Select the next 20 of 22', 'Select the last 2']) {
    await more.click();
    await page.getByRole('button', { name: /^List 20 / }).click();
    await answer(page, 'List 20 items');
    await expect(more).toHaveText(next);
  }
  await expect(page.getByTestId('bulk-rounds')).toHaveCount(0);
  expect(state.sent.map((s) => s.length)).toEqual([20, 20]);
});

test('after listing from far down the grid on a phone, My Stall opens at its top', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await sell(page, 30);
  await page.route('**/api/steam/list', (r) => r.fulfill(json({ listingId: 7, status: 'PENDING_ESCROW', escrowPending: true, depositOfferSent: true })));
  await page.goto('/sell');
  await page.getByRole('button', { name: /^List Hat 28 / }).first().click();
  await page.getByLabel('Asking price').fill('5');
  // The furthest down My Stall was at any moment: it used to open in its footer.
  await page.evaluate(() => {
    window['low'] = -1;
    const look = () => { if (window.location.pathname === '/me/stall') window['low'] = Math.max(window['low'], window.scrollY); requestAnimationFrame(look); };
    look();
  });
  await page.getByRole('button', { name: 'List for Sale' }).click();
  await expect(page).toHaveURL(/\/me\/stall$/);
  await page.waitForTimeout(600);
  expect(await page.evaluate(() => window['low'])).toBe(0);
});
