// @ts-check
// Money questions and the pages around them:
//  - accepting a seller's counter charges the wallet, so it asks first;
//  - Back from the /sell form returns to the item list, Forward to the form;
//  - an item with a Buy Now copy and an auction copy says they are two copies;
//  - a price alert the item already meets does not promise to wait for a drop.
const { test, expect } = require('@playwright/test');
const { answer, question, questionText } = require('./ask');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0,
  tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function signedIn(page, balance = 100) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance })));
}

const COUNTER = { id: 41, listingId: 9, itemId: 5, itemName: 'Red Hat', amount: '1250.00', askingPrice: '1500.00',
  status: 'PENDING', author: 'SELLER', createdAt: Date.now() };

for (const [where, url, name] of [
  ['/offers', '/offers/outgoing', '✓ Accept'],
  ['the profile Offers tab', '/profile?tab=offers&view=outgoing', 'Accept seller counter'],
]) {
  test(`accepting a counter on ${where} asks, naming the charge and the balance after`, async ({ page }) => {
    await signedIn(page, 2000);
    await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([])));
    await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json([COUNTER])));
    let accepted = 0;
    await page.route('**/api/offers/41/accept', (r) => { accepted++; return r.fulfill(json({ finalPrice: 1250 })); });
    await page.goto(url);
    const accept = page.getByRole('button', { name, exact: true });
    await accept.click({ timeout: 20_000 });
    const said = await questionText(page);
    expect(said).toContain('Buy "Red Hat" for $1,250.00?');
    expect(said).toContain('Charged to your wallet $1,250.00');
    expect(said).toContain('Balance after: $750.00.');
    await answer(page, 'Not now');
    expect(accepted).toBe(0);
    await accept.click();
    await answer(page, 'Buy for $1,250.00');
    await expect.poll(() => accepted).toBe(1);
  });
}

test('accepting a counter you cannot afford says how much is missing', async ({ page }) => {
  await signedIn(page, 1000);
  await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([])));
  await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json([COUNTER])));
  await page.goto('/offers/outgoing');
  await page.getByRole('button', { name: '✓ Accept', exact: true }).click({ timeout: 20_000 });
  expect(await questionText(page)).toContain('Your balance is $1,000.00, $250.00 short.');
});

test('money held for auctions you are winning is not offered as the balance to pay a counter', async ({ page }) => {
  await signedIn(page);
  let wallet = { balance: 2000, bidsAmount: 1000 };
  await page.route('**/api/wallet', (r) => r.fulfill(json(wallet)));
  await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([])));
  await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json([COUNTER])));
  await page.goto('/offers/outgoing');
  const accept = page.getByRole('button', { name: '✓ Accept', exact: true });
  await accept.click({ timeout: 20_000 });
  const said = await questionText(page);
  expect(said).toContain("$1,000.00 is held for auctions you're winning.");
  expect(said).toContain('$250.00 short.');
  expect(said).not.toContain('Balance after');
  await answer(page, 'Not now');
  wallet = { balance: 2000, bidsAmount: 100 };
  await accept.click();
  expect(await questionText(page)).toContain('Balance after: $750.00.');
});

test('the /sell form is a step: Back to the list, Forward to the form as typed, Back again leaves', async ({ page }) => {
  await signedIn(page);
  const row = (i) => ({ assetId: `90000${i}`, assetIds: [`90000${i}`], quantity: 1, name: `Test Hat ${i}`, type: 'Hat',
    iconUrl: null, tradable: true, marketable: true, category: 'Hats', rarity: 'Standard', catalogueId: 4242,
    suggestedPrice: 5, steamPrice: null, listedCount: 0, listableQuantity: 1, unlistableReason: null });
  await page.route('**/api/steam/inventory', (r) => r.fulfill(json({ items: [row(1), row(2)], count: 2, assetCount: 2, lastSyncedAt: Date.now() })));
  await page.route('**/api/items/*/recent-sales*', (r) => r.fulfill(json([])));
  await page.route('**/api/listings/item/*', (r) => r.fulfill(json([])));
  await page.goto('/help');
  await page.goto('/sell');
  const cards = page.locator('button.inventory-name');
  await cards.first().click({ timeout: 20_000 });
  const price = page.getByRole('textbox', { name: 'Asking price' });
  await price.fill('12.34');

  await page.goBack();
  await expect(cards).toHaveCount(2);
  await expect(page).toHaveURL(/\/sell$/);
  await page.goForward();
  await expect(price).toHaveValue('12.34');

  // The form's own Back button is the same step, not a second one.
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(cards).toHaveCount(2);
  await page.goBack();
  await expect(page).toHaveURL(/\/help$/);
});

test('reloading the /sell form shows the list, and one Back still leaves the page', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/steam/inventory', (r) => r.fulfill(json({ items: [{ assetId: '900001', assetIds: ['900001'], quantity: 1,
    name: 'Test Hat', tradable: true, marketable: true, category: 'Hats', rarity: 'Standard', listableQuantity: 1, unlistableReason: null }],
    count: 1, assetCount: 1, lastSyncedAt: Date.now() })));
  await page.goto('/help');
  await page.goto('/sell');
  await page.locator('button.inventory-name').first().click({ timeout: 20_000 });
  await expect(page.getByRole('textbox', { name: 'Asking price' })).toBeVisible();
  await page.reload();
  await expect(page.locator('button.inventory-name')).toHaveCount(1, { timeout: 20_000 });
  await expect.poll(() => page.evaluate(() => !!history.state?.sellForm)).toBe(false);
  await page.goBack();
  await expect(page).toHaveURL(/\/help$/);
});

/** An item with one copy at a fixed price and another copy up for auction. */
async function itemWithBoth(page) {
  const all = await (await page.request.get('/api/listings?limit=100')).json();
  const rows = Array.isArray(all) ? all : all.content || all.listings || [];
  const auctions = rows.filter((l) => l.listingType === 'AUCTION').map((l) => l.item.id);
  const both = rows.find((l) => l.listingType === 'BUY_NOW' && auctions.includes(l.item.id));
  expect(both, 'sample data has an item sold both ways').toBeTruthy();
  return both.item.id;
}

test('an item sold both ways says the price and the bid belong to two copies', async ({ page }) => {
  await page.goto(`/item/${await itemWithBoth(page)}`);
  const auction = page.locator('[data-auction-panel]');
  await expect(auction.getByRole('heading', { name: 'Another copy, up for auction' })).toBeVisible({ timeout: 20_000 });
  await expect(auction).toContainText(/Bids here do not change the \$[\d.,]+ copy you can buy now\./);
  const note = page.getByTestId('other-copy-note');
  await expect(note).toContainText(/Another copy is up for auction, (bid|starting) at \$/);
  await note.getByRole('button', { name: 'See auction' }).click();
  await expect(auction).toBeInViewport();
});

test('an alert above the current price says it is already met', async ({ page }) => {
  const id = await itemWithBoth(page);
  await signedIn(page);
  // Real item and listings; anything account-only stays stubbed, since one 401 signs the page out.
  await page.route(/\/api\/(items|listings)\//, (r) => r.continue());
  await page.route('**/api/watchlist/alerts*', (r) => r.fulfill(json(r.request().method() === 'POST' ? { id: 1 } : [])));
  await page.goto(`/item/${id}`);
  await page.getByRole('button', { name: /Set Price Alert/ }).first().click({ timeout: 20_000 });
  await page.getByRole('textbox', { name: 'Price alert target (USD)' }).fill('9000');
  await page.locator('[data-alert-save]').click();
  const toast = page.getByText(/Price alert set/);
  await expect(toast).toContainText(/is already at \$[\d.,]+, within your \$9,000\.00 target/);
  await expect(toast).not.toContainText('drops to');
});
