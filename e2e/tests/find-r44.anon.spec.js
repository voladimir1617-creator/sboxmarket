// @ts-check
const { test, expect } = require('@playwright/test');

// Round 44, finding things: Back after a category pick, the numbers beside the
// filters, a first listing without a trade URL, and a refused bid that says the
// shortage once. The market tests read the demo stock; the rest is stubbed.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const tab = (page, name) => page.locator('.csfloat-subnav-tab', { hasText: name });
const at = (page) => new URL(page.url()).pathname + new URL(page.url()).search;
const count = (page, name) => tab(page, name).locator('.filter-count');
const radio = (page, name) => page.locator('[role="radio"]', { hasText: name });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
});

/** The market, come to from the FAQ inside the site. */
async function market(page) {
  await page.goto('/faq');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 20_000 });
  await page.evaluate(async () => { (await import('/js/router.js')).navigate('/market'); });
  await expect(count(page, 'Hats')).toBeVisible({ timeout: 20_000 });
}

for (const width of [390, 1440]) {
  test(`Back after a category pick returns to the whole market, then leaves (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await market(page);
    await tab(page, 'Hats').click();
    await expect(page).toHaveURL(/\/market\?category=Hats$/);
    // Another category stays on the same step.
    await tab(page, 'Boots').click();
    await expect(page).toHaveURL(/\/market\?category=Boots$/);
    await page.goBack();
    await expect.poll(() => at(page)).toBe('/market');
    await expect(tab(page, 'All').first()).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.results-meta')).not.toContainText('in Boots');
    await page.goForward();
    await expect(tab(page, 'Boots')).toHaveAttribute('aria-pressed', 'true');
    await page.goBack();
    await expect(tab(page, 'All').first()).toHaveAttribute('aria-pressed', 'true');
    await page.goBack();
    await expect(page).toHaveURL(/\/faq$/);
  });
}

test('All, or the chip, undoes the step and keeps the other filters', async ({ page }) => {
  await market(page);
  await tab(page, 'Hats').click();
  await expect(page).toHaveURL(/category=Hats/);
  await radio(page, /^Standard/).first().evaluate((e) => /** @type {HTMLElement} */ (e).click());
  await expect(page).toHaveURL(/rarity=Standard/);
  await tab(page, 'All').first().click();
  await expect.poll(() => at(page)).toBe('/market?rarity=Standard');
  await expect(tab(page, 'All').first()).toHaveAttribute('aria-pressed', 'true');
  await page.goBack();
  await expect(page).toHaveURL(/\/faq$/);
});

test('typing, a price and a rarity add no step', async ({ page }) => {
  await market(page);
  const before = await page.evaluate(() => history.length);
  await page.getByRole('combobox', { name: /search/i }).first().fill('hat');
  await expect(page).toHaveURL(/q=hat/);
  await page.keyboard.press('Escape');
  await page.getByLabel(/minimum price/i).first().fill('1');
  await expect(page).toHaveURL(/min=1/);
  await radio(page, /^Standard/).first().click();
  await expect(page).toHaveURL(/rarity=Standard/);
  expect(await page.evaluate(() => history.length)).toBe(before);
});

test('the other filters keep their numbers after a pick, as the server counts them', async ({ page }) => {
  const asked = [];
  page.on('request', (r) => { if (/\/api\/listings\?/.test(r.url())) asked.push(new URL(r.url()).searchParams); });
  const of = async (q) => (await (await page.request.get(`/api/listings?${q}&group=item&counts=1&limit=1`)).json());
  await market(page);
  const all = await of('sort=price_desc');
  await tab(page, 'Hats').click();
  await expect(page.locator('.results-meta')).toContainText('in Hats');
  await expect(count(page, 'Boots')).toHaveText(String(all.categories.Boots));
  // Known from the page before: nothing more was asked for them.
  expect(asked.filter((q) => q.get('limit') === '1' && !q.get('category'))).toHaveLength(0);

  // A link that names both picks: asked for once the grid is up.
  const auctions = await of('listingType=AUCTION');
  await page.goto('/market?rarity=Standard&type=AUCTION');
  await expect(radio(page, /^Limited/).locator('.filter-count').first()).toHaveText(String(auctions.rarities.Limited), { timeout: 20_000 });
  await expect(radio(page, /^Scarce/).locator('.filter-count').first()).toHaveText(String(auctions.rarities['Off-Market']));
  await expect(radio(page, /^Standard/).locator('.filter-count').first()).toHaveText(String(auctions.rarities.Standard));
});

const GOOD = 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=AbCdEf12';
async function signedIn(page, extra = {}) {
  const user = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, steamId64: '1', tradeUrl: '', ...extra };
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(user)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: 0, currency: 'USD' })));
  return user;
}

for (const custodial of [true, false]) {
  test(`a first listing takes the trade URL in the form and keeps what was typed (bot known: ${custodial})`, async ({ page }) => {
    const user = await signedIn(page);
    /** @type {any[]} */ const calls = [];
    if (custodial) await page.route('**/api/custody', (r) => r.fulfill(json({ custodial: true })));
    await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ count: 1, assetCount: 1, lastSyncedAt: Date.now(), items: [
      { assetId: '900', assetIds: ['900'], quantity: 1, name: 'First Hat', category: 'Hats', rarity: 'Standard', tradable: true, catalogueId: 9, suggestedPrice: 5, listableQuantity: 1, unlistableReason: null }] })));
    await page.route('**/api/profile/trade-url', (r) => {
      const { tradeUrl } = r.request().postDataJSON();
      calls.push(['url', tradeUrl]);
      if (tradeUrl !== GOOD) return r.fulfill(json({ code: 'INVALID', message: 'That trade URL belongs to a different Steam account.' }, 400));
      user.tradeUrl = tradeUrl;
      return r.fulfill(json({ tradeUrl }));
    });
    await page.route('**/api/steam/list', (r) => {
      if (!user.tradeUrl) return r.fulfill(json({ code: 'TRADE_URL_MISSING', message: 'Set your Steam trade URL in Profile before listing — our bot needs it to collect the item from you.' }, 400));
      calls.push(['list', r.request().postDataJSON().price]);
      return r.fulfill(json({ listingId: 5, status: 'ACTIVE' }));
    });
    await page.goto('/sell');
    await page.getByRole('button', { name: /^List First Hat for sale/ }).click({ timeout: 20_000 });
    const price = page.getByLabel('Asking price');
    const note = page.getByLabel(/Seller note/);
    await price.fill('7.50');
    await note.fill('Quick sale');
    const send = page.getByRole('button', { name: /list for sale$/i });
    await send.click();
    const url = page.getByLabel('Where should our bot collect the item?');
    await expect(page.getByRole('alert').filter({ hasText: 'Paste your Steam trade URL first.' })).toBeVisible();
    expect(calls).toEqual([]);
    await url.fill('https://steamcommunity.com/tradeoffer/new/?partner=2&token=x');
    await page.getByRole('button', { name: 'Save trade URL & list for sale' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'belongs to a different Steam account' })).toBeVisible();
    await expect(price).toHaveValue('7.50');
    await expect(note).toHaveValue('Quick sale');
    await url.fill(GOOD);
    await page.getByRole('button', { name: 'Save trade URL & list for sale' }).click();
    await expect(page.locator('.sale-toast').filter({ hasText: 'Listed "First Hat" for $7.50' })).toBeVisible();
    expect(calls.slice(1)).toEqual([['url', GOOD], ['list', 7.5]]);
  });
}

test('a bid the wallet cannot cover is refused in one place; the escrow line opens the FAQ', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page, { tradeUrl: GOOD });
  const item = { id: 5, name: 'Bid Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 10, isListed: true, supply: 1 };
  const l = { id: 70, status: 'ACTIVE', listingType: 'AUCTION', price: 10, currentBid: null, bidCount: 0, sellerUserId: 8, sellerName: 'eve', listedAt: Date.now(), expiresAt: Date.now() + 864e5, item };
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([l])));
  await page.route('**/api/listings/70', (r) => r.fulfill(json(l)));
  await page.route('**/api/bids/listing/70*', (r) => r.fulfill(json([])));
  await page.route('**/api/bids/stream/**', (r) => r.abort());
  await page.route(/\/api\/bids$/, (r) => r.fulfill(json({ code: 'INSUFFICIENT_BALANCE', message: 'Insufficient balance: need $12.00, have $0' }, 400)));
  await page.goto('/item/5');
  const form = page.locator('.auction-bid-form');
  await form.getByRole('textbox', { name: 'Bid amount in US dollars' }).fill('12', { timeout: 20_000 });
  await form.getByRole('button', { name: 'Place Bid' }).click();
  await expect(form.getByRole('alert')).toHaveText(/^Wallet short\. You need \$12\.00 to honor this bid and have \$0\.00\./);
  await expect(form.getByText('Insufficient balance')).toHaveCount(0);
  await page.getByTestId('escrow-line').filter({ visible: true }).first().click();
  await expect(page).toHaveURL(/\/faq$/);
});

test('Forward and Back in one breath leave the filters of the page that is shown', async ({ page }) => {
  await market(page);
  await tab(page, 'Boots').click();
  await expect(page).toHaveURL(/category=Boots/);
  await page.goBack();
  await expect(tab(page, 'All').first()).toHaveAttribute('aria-pressed', 'true');
  for (const gap of [0, 5, 20, 60]) {
    await page.evaluate(async (ms) => {
      const landed = () => new Promise((r) => window.addEventListener('popstate', r, { once: true }));
      let l = landed(); history.forward(); await l;
      if (ms) await new Promise((r) => setTimeout(r, ms));
      l = landed(); history.back(); await l;
    }, gap);
    await page.waitForTimeout(500);
    expect(at(page), `gap ${gap}`).toBe('/market');
    await expect(tab(page, 'All').first()).toHaveAttribute('aria-pressed', 'true');
  }
});
