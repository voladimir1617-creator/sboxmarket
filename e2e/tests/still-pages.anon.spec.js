// @ts-check
const { test, expect } = require('@playwright/test');

// Pages that jumped while loading. Every answer is held back by the test, and
// places are compared before and after it lands, so a slow machine cannot
// change the outcome.
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Still Tester', signedIn: true, sessionEpoch: 0,
  tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdefgh' };
const item = { id: 5, name: 'Still Hat', rarity: 'Standard', category: 'Hats', lowestPrice: 5, isListed: true, supply: 8 };
const row = { id: 71, status: 'ACTIVE', listingType: 'BUY_NOW', price: 5, sellerUserId: 9, sellerName: 'sam', listedAt: Date.now() - 9000, item };

async function signedIn(page) {
  await page.addInitScript(() => localStorage.setItem('sb_cookie_consent', 'accepted'));
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: 500, currency: 'USD' })));
}
/** Hold every answer from `url` until the returned function is called. */
async function hold(page, url, body) {
  let go;
  const held = new Promise((ok) => { go = ok; });
  await page.route(url, async (r) => { await held; await r.fulfill(json(body)); });
  return go;
}
const top = (loc) => loc.evaluate((e) => e.getBoundingClientRect().top + window.scrollY);
const SIZES = [{ width: 1440, height: 900 }, { width: 820, height: 1180 }, { width: 390, height: 844 }];

for (const vp of SIZES) {
  test.describe(`${vp.width}px`, () => {
    test.use({ viewport: vp, isMobile: vp.width < 1000, hasTouch: vp.width < 1000 });

    test(`a search with one result leaves the footer below the screen at ${vp.width}px`, async ({ page }) => {
      await signedIn(page);
      const answer = await hold(page, /\/api\/listings(\?|$)/, [row]);
      await page.goto('/market?q=still');
      const footer = page.locator('.site-footer');
      await expect(page.locator('.listing-grid .skeleton-card').first()).toBeVisible({ timeout: 20_000 });
      expect(await top(footer)).toBeGreaterThanOrEqual(vp.height);
      answer();
      await expect(page.getByText('Still Hat').first()).toBeVisible();
      await expect(page.locator('.listing-grid .skeleton-card')).toHaveCount(0);
      expect(await top(footer)).toBeGreaterThanOrEqual(vp.height);
    });

    test(`few results are followed by popular items and Recent sales, with no hole at ${vp.width}px`, async ({ page }) => {
      await signedIn(page);
      const sale = { listingId: 90, itemId: 6, itemName: 'Sold Hat', category: 'Hats', rarity: 'Standard', price: 3, soldAt: Date.now() - 60_000 };
      const other = { ...row, id: 72, item: { ...item, id: 7, name: 'Popular Hat' } };
      await page.route('**/api/listings/recent-sales*', (r) => r.fulfill(json([sale])));
      const popular = await hold(page, '**/api/listings/hottest*', [row, other]);
      await page.route(/\/api\/listings(\?|$)/, (r) => r.fulfill(json([row])));
      await page.goto('/market?q=still');
      const sales = page.locator('.ticker-section');
      const rail = page.locator('.just-listed-rail');
      await expect(sales).toBeVisible({ timeout: 20_000 });
      await expect(rail.locator('.skeleton-card').first()).toBeAttached();
      const before = await top(sales);
      popular();
      await expect(rail.getByText('Popular Hat').first()).toBeVisible();
      // The item found is not repeated under itself.
      await expect(rail.getByText('Still Hat')).toHaveCount(0);
      expect(Math.abs(await top(sales) - before)).toBeLessThanOrEqual(10);
      const end = await rail.evaluate((e) => e.getBoundingClientRect().bottom + window.scrollY);
      expect(await top(sales) - end).toBeLessThanOrEqual(100);
    });

    test(`the offers stay put when their status filters arrive at ${vp.width}px`, async ({ page }) => {
      await signedIn(page);
      const offers = ['PENDING', 'ACCEPTED', 'REJECTED', 'COUNTERED', 'CANCELLED', 'EXPIRED'].map((status, i) => ({ id: i + 1, status,
        amount: 4, askingPrice: 5, listingId: 70 + i, itemId: 5, itemName: `Offer Hat ${i}`, sellerName: 'sam', sellerUserId: 9, buyerUserId: 1, author: 'USER', createdAt: Date.now() - i * 1000 }));
      await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([])));
      const answer = await hold(page, '**/api/offers/outgoing*', offers);
      await page.goto('/offers/outgoing');
      const panel = page.locator('#offers-modal-panel-outgoing');
      await expect(page.getByTestId('offers-skeleton')).toBeVisible({ timeout: 20_000 });
      const before = await top(panel);
      answer();
      await expect(page.getByText('Offer Hat 0')).toBeVisible();
      expect(Math.abs(await top(panel) - before)).toBeLessThanOrEqual(1);
      // One line of filters, none for a status with no offers.
      const chips = page.getByRole('group', { name: 'Offer status' }).getByRole('button');
      await expect(chips).toHaveCount(7);
      expect(new Set(await chips.evaluateAll((c) => c.map((e) => Math.round(e.getBoundingClientRect().top)))).size).toBe(1);
    });

    test(`the account page stays put when its grey rows give way at ${vp.width}px`, async ({ page }) => {
      await signedIn(page);
      const answer = await hold(page, '**/api/trades', []);
      await page.goto('/profile/trades');
      const main = page.locator('.acct-main');
      await expect(main.getByTestId('rows-loading')).toBeVisible({ timeout: 20_000 });
      // The grey rows' box starts where the content will.
      const before = await top(main);
      const inner = await top(main.getByTestId('rows-loading').locator('xpath=..'));
      answer();
      await expect(main.getByTestId('rows-loading')).toHaveCount(0);
      expect(Math.abs(await top(main) - before)).toBeLessThanOrEqual(1);
      expect(Math.abs(inner - before)).toBeLessThanOrEqual(1);
    });

    test(`the notifications stay put when they replace their stand-ins at ${vp.width}px`, async ({ page }) => {
      await signedIn(page);
      const rows = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, kind: 'TRADE_CREATED', title: `Note ${i}`, body: 'Text', read: i > 4, createdAt: Date.now() - i * 1000 }));
      const answer = await hold(page, /\/api\/notifications(\?|$)/, { items: rows, unread: 5 });
      await page.goto('/notifications');
      const feed = page.locator('.notif-feed');
      await expect(page.getByTestId('notifications-skeleton')).toBeVisible({ timeout: 20_000 });
      const before = await top(feed);
      answer();
      await expect(page.getByText('Note 0')).toBeVisible();
      await expect(page.getByTestId('notifications-skeleton')).toHaveCount(0);
      expect(Math.abs(await top(feed) - before)).toBeLessThanOrEqual(1);
    });

    test(`the database table stays put when the count lands at ${vp.width}px`, async ({ page }) => {
      await signedIn(page);
      const answer = await hold(page, '**/api/database*', { items: [item], total: 1, indexed: 39 });
      await page.goto('/db');
      const table = page.locator('.db-table-scroll');
      await expect(page.getByRole('status', { name: 'Loading database' })).toBeVisible({ timeout: 20_000 });
      const before = await top(table);
      answer();
      await expect(page.locator('.db-meta')).toBeVisible();
      await expect(page.getByRole('status', { name: 'Loading database' })).toHaveCount(0);
      expect(Math.abs(await top(table) - before)).toBeLessThanOrEqual(1);
    });
  });
}

for (const [status, line] of [['WINNING', "You're the top bidder"], ['OUTBID', 'You were outbid']]) {
  test(`an auction opens with "${line}" already in the panel`, async ({ page }) => {
    await signedIn(page);
    const auction = { ...row, listingType: 'AUCTION', currentBid: 7, bidCount: 1, expiresAt: Date.now() + 3600_000 };
    await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
    await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([auction])));
    await page.route(/\/api\/listings\/71(\?|$)/, (r) => r.fulfill(json(auction)));
    await page.route('**/api/bids/listing/71', (r) => r.fulfill(json([{ id: 1, listingId: 71, bidderUserId: 1, bidderName: 'me',
      amount: 7, status, kind: 'MANUAL', createdAt: Date.now() - 60_000 }])));
    // Note whether the panel was ever in the page without the line.
    await page.addInitScript(() => {
      window.__bare = 0;
      new MutationObserver(() => {
        const p = document.querySelector('.auction-panel');
        if (p && !p.querySelector('.auction-status-banner')) window.__bare++;
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto('/item/5?listing=71');
    await expect(page.locator('.auction-panel')).toContainText(line, { timeout: 20_000 });
    expect(await page.evaluate(() => window.__bare)).toBe(0);
  });
}

for (const vp of [{ width: 820, height: 1180 }, { width: 844, height: 390 }]) {
  test(`the database sort box shows its longest choice whole at ${vp.width}x${vp.height}`, async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: vp, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    await signedIn(page);
    await page.route('**/api/database*', (r) => r.fulfill(json({ items: [item], total: 1, indexed: 39 })));
    await page.goto('/db');
    const sort = page.getByLabel('Sort catalogue by');
    await expect(sort).toBeVisible({ timeout: 20_000 });
    // A copy left to its own width is as wide as its longest choice.
    const [has, needs] = await sort.evaluate((s) => {
      const c = s.cloneNode(true);
      c.style.cssText = 'position:absolute;width:max-content;max-width:none;min-width:0';
      s.parentElement.append(c);
      const w = c.getBoundingClientRect().width;
      c.remove();
      return [s.getBoundingClientRect().width, w];
    });
    expect(has).toBeGreaterThanOrEqual(needs - 1);
    await ctx.close();
  });
}

test.describe('768px', () => {
  test.use({ viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true });

  test('the profile stays put when long amounts arrive', async ({ page }) => {
    await signedIn(page);
    const answer = await hold(page, '**/api/profile/me', { user: ME, portfolio: { totalValue: 183251.87 },
      stats: { totalSold: 426.62, salesInEscrow: 12842.64, totalPurchased: 114673.26, net: -114246.64 },
      accountStanding: { state: 'good', note: 'No restrictions on your account.' } });
    await page.goto('/profile');
    const standing = page.getByTestId('account-standing');
    await expect(standing).toHaveAttribute('aria-busy', 'true', { timeout: 20_000 });
    const before = await top(standing);
    answer();
    await expect(page.locator('.profile-cols')).toContainText('$183,251.87');
    await expect(standing).not.toHaveAttribute('aria-busy', 'true');
    expect(Math.abs(await top(standing) - before)).toBeLessThanOrEqual(1);
  });

  test('My Stall stays put when its payouts arrive, with its tools on one line', async ({ page }) => {
    await signedIn(page);
    const mine = [71, 72, 73].map((id) => ({ ...row, id, sellerUserId: 1 }));
    await page.route('**/api/listings/my-stall*', (r) => r.fulfill(json(mine)));
    await page.route('**/api/offers/best-per-listing', (r) => r.fulfill(json(Object.fromEntries(mine.map((l) => [l.id, { count: 1, bestAmount: 4 }])))));
    const answer = await hold(page, '**/api/wallet/payouts*', { available: 0, held: 0, history: [],
      pending: { amount: 12842.64, count: 3 }, nextReleaseAt: Date.now() + 3 * 86400_000 });
    await page.goto('/me/stall');
    const payouts = page.getByTestId('seller-payouts');
    const bar = page.locator('.mystall-bar');
    const sell = page.locator('.stall-toolbar').getByRole('link', { name: 'Sell an item' });
    await expect(sell).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'With offers 3' })).toBeVisible();
    await expect(payouts).toHaveAttribute('aria-busy', 'true');
    const before = await top(bar);
    answer();
    await expect(payouts).toContainText('$12,842.64 in escrow');
    // The line under test is the one that needs two rows.
    expect(await payouts.locator('p').evaluate((p) => { const r = document.createRange(); r.selectNodeContents(p);
      return new Set([...r.getClientRects()].map((x) => Math.round(x.bottom / 12))).size; })).toBeGreaterThan(1);
    expect(Math.abs(await top(bar) - before)).toBeLessThanOrEqual(1);
    expect(Math.abs(await top(sell) - await top(page.getByRole('button', { name: 'Share stall' })))).toBeLessThanOrEqual(1);
  });

  test('the transactions never say there are none while they load', async ({ page }) => {
    await signedIn(page);
    const answer = await hold(page, '**/api/wallet/transactions', [{ id: 1, type: 'DEPOSIT', status: 'COMPLETED', amount: 100,
      description: 'Card deposit', createdAt: Date.now() - 60_000 }]);
    await page.goto('/profile/transactions');
    const panel = page.locator('#profile-panel-transactions');
    await expect(panel.getByTestId('rows-loading')).toBeVisible({ timeout: 20_000 });
    await expect(panel).not.toContainText('No transactions yet');
    const before = await top(panel);
    answer();
    await expect(panel).toContainText('Card deposit');
    expect(Math.abs(await top(panel) - before)).toBeLessThanOrEqual(1);
  });
});

test('on a phone on its side the picture never covers the auction', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await signedIn(page);
  const auction = { ...row, id: 71, listingType: 'AUCTION', currentBid: 7, bidCount: 1, expiresAt: Date.now() + 3600_000 };
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([{ ...row, id: 70 }, auction])));
  await page.goto('/item/5');
  const bid = page.locator('.modal-body .auction-bid').first();
  await expect(bid).toBeVisible({ timeout: 20_000 });
  // Put the bid where the picture sticks, then ask what is on top there.
  const seen = await bid.evaluate(async (e) => {
    window.scrollBy({ top: e.getBoundingClientRect().top - 120, behavior: 'instant' });
    await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
    const r = e.getBoundingClientRect(), pic = document.querySelector('.modal-preview').getBoundingClientRect();
    return { behind: pic.top < r.top && pic.bottom > r.top && pic.right > r.left, onTop: e.contains(document.elementFromPoint(r.left + 8, r.top + r.height / 2)) };
  });
  expect(seen).toEqual({ behind: true, onTop: true });
  await ctx.close();
});
