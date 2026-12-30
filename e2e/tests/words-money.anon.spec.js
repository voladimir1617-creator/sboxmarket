// @ts-check
// Words about money and offers that must match what the server will do.
// Every answer is given here, so nothing on the test server changes.
const { test, expect } = require('@playwright/test');
const { answer, question, questionText } = require('./ask');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0,
  tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const DAY = 86_400_000;
const item = { id: 5, name: 'Red Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 20, isListed: true, supply: 1, totalSold: 5 };
const copy = { id: 70, status: 'ACTIVE', listingType: 'BUY_NOW', price: 20, sellerUserId: 8, sellerName: 'eve', listedAt: Date.now(), item };

async function signedIn(page, wallet = { balance: 100 }) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json(wallet)));
}
async function offers(page, incoming, outgoing) {
  await page.route('**/api/offers/incoming*', (r) => r.fulfill(json(incoming)));
  await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json(outgoing)));
}
// One time for all: rows made a millisecond apart changed places.
const NOW = Date.now();
const offer = (id, more = {}) => ({ id, listingId: 70, itemId: 5, itemName: 'Red Hat', amount: '14.50', askingPrice: '20.00', status: 'PENDING',
  author: 'USER', buyerUserId: 2, buyerName: 'bob', sellerUserId: 1, parentOfferId: null, createdAt: NOW - 3600_000, ...more });

test('the offer drawer counts money held by bids as not there', async ({ page }) => {
  await signedIn(page, { balance: 70, bidsAmount: 60.8 });
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([copy])));
  await page.goto('/item/5');
  await page.getByRole('button', { name: /make (an )?offer/i }).first().click({ timeout: 20_000 });
  const terms = page.getByTestId('offer-terms');
  await expect(terms).toContainText("Your balance: $70.00 ($60.80 held for auctions you're winning).");
  await page.getByLabel('Offer amount in USD').fill('15');
  await expect(terms).toContainText("Your balance is $70.00, but $60.80 is held for auctions you're winning. You are $5.80 short");
  await page.getByLabel('Offer amount in USD').fill('9');
  await expect(terms).not.toContainText('short');
});

for (const [where, url, name] of [['/offers', '/offers/outgoing', '✓ Accept'],
  ['the profile Offers tab', '/profile?tab=offers&view=outgoing', 'Accept seller counter']]) {
  test(`a counter you cannot pay offers the top-up on ${where}`, async ({ page }) => {
    await signedIn(page, { balance: 10 });
    await offers(page, [], [offer(41, { author: 'SELLER', buyerUserId: 1, sellerUserId: 2 })]);
    let accepted = 0;
    await page.route('**/api/offers/41/accept', (r) => { accepted++; return r.fulfill(json({ code: 'INSUFFICIENT_BALANCE' }, 402)); });
    await page.goto(url);
    await page.getByRole('button', { name, exact: true }).click({ timeout: 20_000 });
    expect(await questionText(page)).toContain('Your balance is $10.00, $4.50 short.');
    await expect(question(page).getByRole('button', { name: /^Buy for/ })).toHaveCount(0);
    await answer(page, 'Add $4.50');
    await expect(page).toHaveURL(/\/wallet/);
    await expect(page.getByTestId('buy-return')).toContainText('$4.50 more is needed for Red Hat.');
    await expect(page.getByTestId('buy-return').getByRole('link')).toHaveAttribute('href', '/offers/outgoing');
    expect(accepted).toBe(0);
  });
}

test('with deposits closed, that counter offers no top-up', async ({ page }) => {
  await signedIn(page, { balance: 10, depositsClosed: 'demo' });
  await offers(page, [], [offer(41, { author: 'SELLER', buyerUserId: 1, sellerUserId: 2 })]);
  await page.goto('/offers/outgoing');
  await page.getByRole('button', { name: '✓ Accept', exact: true }).click({ timeout: 20_000 });
  expect(await questionText(page)).toContain('Payments are switched off here');
  await expect(question(page).getByRole('button')).toHaveText(['Close']);
});

// 51 was accepted and not paid; 52 was countered, and its counter 53 ended.
const ENDED = [offer(53, { author: 'SELLER', status: 'REJECTED', parentOfferId: 52 }), offer(52, { status: 'CLOSED' }), offer(51, { status: 'CLOSED' })];
for (const [side, urls, words] of [
  ['seller', ['/offers/incoming', '/profile?tab=offers'], "You accepted, but the buyer's payment didn't go through"],
  ['buyer', ['/offers/outgoing', '/profile?tab=offers&view=outgoing'], "The offer was accepted, but your payment didn't go through"],
]) {
  test(`an accepted offer that was not paid says so to the ${side}`, async ({ page }) => {
    await signedIn(page);
    await offers(page, side === 'seller' ? ENDED : [], side === 'buyer' ? ENDED : []);
    for (const url of urls) {
      await page.goto(url);
      await expect(page.locator('.offer-row')).toHaveCount(3, { timeout: 20_000 });
      await expect(page.getByTestId('offer-closed-why')).toHaveCount(1);
      await expect(page.locator('.offer-row').nth(2).getByTestId('offer-closed-why')).toContainText(words);
      if (side === 'seller') await expect(page.getByTestId('offer-closed-why')).not.toContainText(/balance|\$/);
    }
  });
}

test('removing a listing says when an offer on it would count as ignored', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([{ ...copy, sellerUserId: 1 },
    { ...copy, id: 71, sellerUserId: 1, item: { ...item, id: 6, name: 'Blue Hat' } }])));
  await offers(page, [offer(61, { createdAt: Date.now() - 2 * DAY }), offer(62, { listingId: 71 })], []);
  await page.goto('/me/stall');
  const remove = (n) => page.locator('.stall-row', { hasText: n }).getByRole('button', { name: /remove|cancel/i }).first();
  await remove('Red Hat').click({ timeout: 20_000 });
  const said = await answer(page, 'Keep listing');
  expect(said).toContain('An offer has waited more than 24 hours for your answer. If you go on, it counts as ignored in your response rate.');
  expect(said).toContain('answer it in Offers first');
  await remove('Blue Hat').click();
  expect(await answer(page, 'Keep listing')).not.toContain('ignored');
  await page.locator('summary', { hasText: /^More$/ }).click({ timeout: 20_000 });
  await page.getByRole('button', { name: /Cancel all/ }).click();
  expect(await answer(page, 'Keep listings')).toContain('counts as ignored');
});

test('a price cleared on purpose stays blank after the others are listed', async ({ page }) => {
  await signedIn(page);
  let up = false;
  const row = (id, name, suggestedPrice) => ({ assetId: id, assetIds: [id], quantity: 1, name, type: 'Hat', iconUrl: null, tradable: true, marketable: true,
    category: 'Hats', rarity: 'Standard', catalogueId: Number(id), suggestedPrice, steamPrice: null, listedCount: 0, listableQuantity: 1, listableAssetIds: [id], unlistableReason: null });
  await page.route('**/api/steam/inventory*', (r) => {
    const items = (up ? [] : [row('901', 'Alpha Hat', 10)]).concat(row('902', 'Beta Hat', 20));
    return r.fulfill(json({ items, count: items.length, assetCount: items.length, lastSyncedAt: Date.now() }));
  });
  await page.route('**/api/steam/list-bulk', (r) => { up = true; return r.fulfill(json({ ok: [{ assetId: '901', listingId: 1, status: 'ACTIVE' }], failed: [] })); });
  await page.goto('/sell');
  for (const n of ['Alpha Hat', 'Beta Hat']) await page.getByRole('checkbox', { name: `Select ${n} for bulk listing` }).check({ force: true });
  await page.getByLabel('Price for Beta Hat in USD').fill('');
  await page.getByRole('button', { name: /^List 1 / }).click();
  await answer(page, 'List 1 item');
  await expect(page.locator('.sell-bulk-bar')).toContainText('1 selected for bulk list');
  await expect(page.getByLabel('Bulk list price in USD')).toHaveValue('');
});

test('after buying the last copy the item page counts that sale', async ({ page }) => {
  await signedIn(page);
  let sold = false;
  await page.route(/\/api\/listings(\?|$)/, (r) => r.fulfill(json({ items: [copy], total: 1 })));
  await page.route('**/api/items/5', (r) => r.fulfill(json(sold ? { ...item, totalSold: 6 } : item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json(sold ? [] : [copy])));
  await page.route('**/api/listings/70/buy', (r) => { sold = true; return r.fulfill(json({ itemName: 'Red Hat', price: 20, tradeOpened: true })); });
  await page.goto('/market');
  await page.locator('a[href^="/item/5"]').first().click({ timeout: 20_000 });
  const chips = page.locator('.modal-demand-chip');
  await expect(chips.filter({ hasText: /^5 sold$/ })).toBeVisible({ timeout: 20_000 });
  await page.locator('.item-rail-actions-buy').click();
  await page.getByRole('button', { name: /^Confirm purchase/ }).click();
  await expect(chips.filter({ hasText: /^0 listings$/ })).toBeVisible();
  await expect(chips.filter({ hasText: /^6 sold$/ })).toBeVisible();
});

test('an ended auction with no bids and no other copy says so once', async ({ page }) => {
  await signedIn(page);
  const over = { ...copy, id: 71, status: 'SOLD', unsold: true, listingType: 'AUCTION', price: 5, currentBid: null, bidCount: 0, expiresAt: Date.now() - 30_000 };
  let others = [];
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json(others)));
  await page.route(/\/api\/listings\/71(\?|$)/, (r) => r.fulfill(json(over)));
  await page.route('**/api/bids/listing/71', (r) => r.fulfill(json([])));
  await page.goto('/item/5?listing=71');
  await expect(page.locator('.auction-panel')).toContainText('Auction ended with no bids', { timeout: 20_000 });
  await expect(page.getByTestId('ended-link-note')).toHaveCount(0);
  others = [copy];
  await page.reload();
  await expect(page.getByTestId('ended-link-note')).toContainText('The listings here are other copies.');
});

async function itemPage(page, wallet, thread = [], listing = copy) {
  await signedIn(page, wallet);
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([listing])));
  await page.route('**/api/offers/thread/70', (r) => r.fulfill(json(thread)));
  await page.goto('/item/5');
}

test('the item page counts money held by bids as not there', async ({ page }) => {
  await itemPage(page, { balance: 70, bidsAmount: 60.8 });
  await expect(page.locator('.item-note.is-bad')).toHaveText(
    /Balance \$70\.00 \(\$60\.80 held for auctions you're winning\), \$10\.80 short of this price\./, { timeout: 20_000 });
});

for (const [who, buyer, seller, words] of [
  ['seller', 2, 1, "You accepted, but the buyer's payment didn't go through"],
  ['buyer', 1, 8, "The offer was accepted, but your payment didn't go through"],
  ['anyone else', null, 8, null],
]) {
  test(`the item page's offer thread says why an unpaid offer closed, to ${who}`, async ({ page }) => {
    const thread = ENDED.map((o) => ({ ...o, buyerUserId: buyer, sellerUserId: seller }));
    await itemPage(page, { balance: 100 }, thread, { ...copy, sellerUserId: seller });
    await expect(page.locator('.item-offer-bubble')).toHaveCount(3, { timeout: 20_000 });
    await expect(page.getByTestId('offer-closed-why')).toHaveCount(words ? 1 : 0);
    if (words) await expect(page.locator('.item-offer-bubble').first().getByTestId('offer-closed-why')).toContainText(words);
  });
}

test('the star bars say what they count when the average counts otherwise', async ({ page }) => {
  await signedIn(page);
  const rows = [5, 5, 5, 1].map((rating, i) => ({ id: 900 + i, rating, comment: 'ok', fromDisplayName: 'A', createdAt: Date.now() }));
  await page.route(/\/api\/reviews\/user\/1(\?.*)?$/, (r) => r.fulfill(json(rows)));
  let summary = { count: 4, average: 3, averageRaw: 3, histogram: [3, 0, 0, 0, 1] };
  await page.route('**/api/reviews/user/1/summary', (r) => r.fulfill(json(summary)));
  await page.route(/\/api\/listings\/stall\/8(\?.*)?$/, (r) => r.fulfill(json({ seller: { id: 8, displayName: 'eve' }, listings: [], count: 0, rating: summary })));
  const said = page.getByText('The bars count every review. The average counts each buyer once.');
  for (const url of ['/profile/reviews', '/stall/8']) {
    await page.goto(url);
    await expect(said).toBeVisible({ timeout: 20_000 });
  }
  summary = { count: 4, average: 4, averageRaw: 4, histogram: [3, 0, 0, 0, 1] };
  await page.goto('/profile/reviews');
  await expect(page.locator('.rating-breakdown')).toBeVisible({ timeout: 20_000 });
  await expect(said).toHaveCount(0);
});

test('help says who sends the item and when there is nothing to confirm', async ({ page }) => {
  for (const [custodial, yes, no] of [
    [true, 'If our bot sent it, the trade completes on its own', null],
    [false, 'they send you a Steam trade offer', 'our bot sent it'],
  ]) {
    await page.unrouteAll();
    await signedIn(page);
    await page.route('**/api/custody', (r) => r.fulfill(json({ custodial })));
    await page.goto('/help');
    const step = page.locator('.help-step', { hasText: 'Receive the item' });
    await expect(step).toContainText(yes, { timeout: 20_000 });
    if (no) await expect(step).not.toContainText(no);
  }
});

test('a cart of SkinBox items is not said to wait on a seller', async ({ page }) => {
  await signedIn(page);
  const house = { ...copy, sellerUserId: null, sellerName: null };
  await page.route(/\/api\/cart(\?.*)?$/, (r) => r.fulfill(json([{ ...house, listingId: 70, listing: house }])));
  await page.route(/\/api\/listings\/70(\?.*)?$/, (r) => r.fulfill(json(house)));
  await page.addInitScript((l) => { try { localStorage.setItem('sb_cart', JSON.stringify([l])); } catch (_) {} },
    { id: 70, listingId: 70, name: 'Red Hat', price: 20, sellerUserId: null, itemId: 5, item });
  await page.goto('/cart');
  await page.getByRole('button', { name: /checkout|buy/i }).first().click({ timeout: 20_000 });
  const box = page.getByRole('dialog', { name: 'Confirm purchase' });
  await expect(box).toContainText('Platform Inventory');
  await expect(box).not.toContainText(/until each|seller delivers/);
});
