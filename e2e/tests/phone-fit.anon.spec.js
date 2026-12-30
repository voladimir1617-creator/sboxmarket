// @ts-check
// Phones: boxes wide enough to read, answers in sight, and nothing squeezed
// into a sliver, broken inside a word or left alone on a line.
const { test, expect } = require('@playwright/test');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true,
  email: 'me@example.com', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const DAY = 86400000;

async function signedIn(page) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 0 })));
}
const box = async (loc) => {
  const b = await loc.boundingBox();
  if (!b) throw new Error('not on the page');
  return { ...b, right: b.x + b.width, bottom: b.y + b.height };
};
/** Width left for text, and what the text needs. */
const room = (loc) => loc.evaluate((e) => {
  const s = getComputedStyle(e);
  return e.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
});
/** Words of an element that are split over two lines. */
const brokenWords = (loc) => loc.evaluateAll((els) => els.flatMap((e) => {
  const out = [];
  const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    for (const m of (n.textContent || '').matchAll(/[\w$.,]+/g)) {
      const g = document.createRange();
      g.setStart(n, m.index); g.setEnd(n, m.index + m[0].length);
      if (new Set([...g.getClientRects()].map((r) => Math.round(r.y))).size > 1) out.push(m[0]);
    }
  }
  return out;
}));

for (const [width, height] of [[320, 568], [360, 740], [390, 844]]) {
  test.describe(`at ${width}`, () => {
    test.use({ viewport: { width, height }, hasTouch: true, isMobile: true });

    test('the auto-accept percent can be read while it is typed', async ({ page }) => {
      await signedIn(page);
      await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([{ id: 1, price: 12, status: 'ACTIVE', listingType: 'BUY_NOW',
        listedAt: Date.now() - DAY, item: { id: 1, name: 'Wizard Hat', category: 'Hats', rarity: 'Standard' } }])));
      await page.goto('/me/stall');
      await page.locator('.stall-row').getByRole('button', { name: /^Edit/ }).click();
      const pct = page.getByLabel(/^Auto-accept offers at this %/);
      await pct.fill('15');
      expect(await room(pct)).toBeGreaterThan(40);
      expect((await box(pct)).right).toBeLessThanOrEqual(width);
    });

    test('a long question keeps its answers on the screen', async ({ page }) => {
      await signedIn(page);
      const items = Array.from({ length: 20 }, (_, i) => ({ assetId: `${i + 1}`, assetIds: [`${i + 1}`], quantity: 1,
        name: `Hand-Stitched Vintage Aviator Jacket ${i + 1}`, type: 'Jacket', iconUrl: null, tradable: true, marketable: true, category: 'Jackets',
        rarity: 'Standard', catalogueId: i + 1, suggestedPrice: 5, steamPrice: null, listedCount: 0, listableQuantity: 1,
        listableAssetIds: [`${i + 1}`], unlistableReason: null }));
      await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ items, count: 20, assetCount: 20, lastSyncedAt: Date.now() })));
      await page.goto('/sell');
      await page.getByRole('button', { name: /^Select 20/ }).first().click();
      await page.locator('button', { hasText: /^List 20 items/ }).first().click();
      const ask = page.locator('dialog.ask');
      await expect(ask).toBeVisible();
      for (const b of await ask.getByRole('button').all()) await expect(b).toBeInViewport({ ratio: 1 });
      expect(await ask.evaluate((e) => e.scrollTop)).toBe(0);
      // The end of the question can still be read above the answers.
      await ask.evaluate((e) => { e.scrollTop = e.scrollHeight; });
      const body = await box(ask.locator('.ask-body'));
      expect(body.bottom).toBeLessThanOrEqual((await box(ask.locator('.ask-actions'))).y);
    });

    test('Buy Now on an auction fits its own button', async ({ page }) => {
      const all = await (await page.request.get('/api/listings?limit=100')).json();
      const base = all.find((l) => l.listingType === 'AUCTION' && l.status === 'ACTIVE');
      expect(base, 'the demo data has a live auction').toBeTruthy();
      const a = { ...base, price: 61.5, currentBid: 61.5, bidCount: 4, buyNowPrice: 150, sellerUserId: 99 };
      await page.route(`**/api/listings/${base.id}`, (r) => r.fulfill(json(a)));
      await page.route(`**/api/listings/item/${base.item.id}*`, (r) => r.fulfill(json([a])));
      await page.route(`**/api/bids/listing/${base.id}*`, (r) => r.fulfill(json([])));
      await page.goto(`/item/${base.item.id}`);
      const buy = page.locator('.auction-status-banner .buy-btn');
      await expect(buy).toHaveText('Sign in to buy');
      const over = await buy.evaluate((e) => {
        const g = document.createRange(); g.selectNodeContents(e);
        const t = g.getBoundingClientRect(), b = e.getBoundingClientRect();
        return Math.min(t.left - b.left, b.right - t.right);
      });
      expect(over).toBeGreaterThanOrEqual(8);
    });

    test('an offer gives its words the width, not the figures', async ({ page }) => {
      await signedIn(page);
      await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json([])));
      await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([{ id: 7, listingId: 3, itemId: 25, buyerUserId: 5, sellerUserId: 1,
        amount: 11232, askingPrice: 15600, status: 'PENDING', author: 'USER', buyerName: 'EmberWolf', itemName: 'Tactical Backpack',
        message: 'Would you take this? I can pay right away and I am online all evening.', createdAt: Date.now(), updatedAt: Date.now(),
        expiresAt: Date.now() + 7 * DAY, buyerCompletedTrades: 1, buyerReviewCount: 0 }])));
      await page.goto('/offers');
      const row = page.locator('.offer-row').filter({ hasText: 'Tactical Backpack' });
      await expect(row.getByTestId('offer-net')).toHaveText('You receive $11,007.36');
      expect((await box(row.locator('.offer-body'))).width).toBeGreaterThan(200);
      expect((await box(row.locator('.item-name'))).height).toBeLessThan(30);
      const right = (await box(row)).right;
      for (const part of await row.locator('.offer-prices > *').all()) expect((await box(part)).right).toBeLessThanOrEqual(right + 1);
    });

    test('the trouble banner is short and says it in plain words', async ({ page }) => {
      await page.route('**/api/**', (r) => r.fulfill(json({ code: 'UNAVAILABLE' }, 503)));
      await page.goto('/market');
      const banner = page.getByRole('alert').filter({ hasText: /temporarily unavailable/ });
      await expect(banner).toBeVisible({ timeout: 20_000 });
      await expect(banner).toContainText('Your wallet, listings and trades are safe.');
      await expect(banner).not.toContainText(/degraded/);
      expect((await box(banner)).height).toBeLessThan(110);
    });

    test('Create and Clear read never sit on the line of the tabs', async ({ page }) => {
      await signedIn(page);
      await page.route('**/api/loadouts/**', (r) => r.fulfill(json([])));
      await page.route(/\/api\/notifications(\?.*)?$/, (r) => r.fulfill(json({ unread: 33, items: Array.from({ length: 74 }, (_, i) => ({
        id: i + 1, kind: 'OFFER_RECEIVED', title: `Offer ${i + 1}`, body: 'x', read: i >= 33, createdAt: Date.now() })) })));
      for (const [path, bar, button] of [['/loadout', '.loadout-tabs', '+ Create'], ['/notifications', '.notif-tabs', 'Clear read']]) {
        await page.goto(path);
        const btn = page.locator(bar).getByRole('button', { name: button, exact: true });
        await expect(btn).toBeVisible({ timeout: 20_000 });
        const b = await box(btn);
        const tab = await box(page.locator(`${bar} .offer-tab`).first());
        expect(b.right).toBeLessThanOrEqual(width);
        // Beside the tabs, or on a line of its own with no rule through it.
        if (width >= 360) expect(b.y).toBeLessThan(tab.bottom);
        else expect(b.y >= tab.bottom + 4 || b.y < tab.bottom - 20).toBe(true);
        expect(await page.locator(bar).evaluate((e) => getComputedStyle(e).borderBottomWidth)).toBe('0px');
      }
    });

    test('the small pictures on the home page break no word', async ({ page }) => {
      await page.route(/\/api\/listings(\?|$)/, async (r) => {
        const res = await r.fetch();
        await r.fulfill({ response: res, body: (await res.text()).replace(/"name":"[^"]*"/g, '"name":"Halloween Hoodie 2025"') });
      });
      await page.goto('/');
      const names = page.locator('.hero-window > :not(:first-child) .csfloat-home-hero-feature-name');
      await expect(names.first()).toHaveText('Halloween Hoodie 2025', { timeout: 20_000 });
      expect(await brokenWords(names)).toEqual([]);
      expect(await names.evaluateAll((n) => n.every((e) => e.scrollHeight <= e.clientHeight + 1))).toBe(true);
    });

    test('Sold: what is left stands under the gross with Filter and More beside it, no stray dot', async ({ page }) => {
      await signedIn(page);
      await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([])));
      await page.route('**/api/listings/my-stall/sold*', (r) => r.fulfill(json([{ id: 1, price: 15903.1, status: 'SOLD', soldAt: Date.now() - 40 * DAY,
        item: { id: 1, name: 'Scientist Gloves', category: 'Gloves' } }])));
      await page.goto('/me/stall/sold');
      const bar = page.locator('.mystall-sold-summary');
      const net = bar.locator('.mystall-sold-hint');
      await expect(net).toContainText('Net after 2% fee');
      expect(await net.innerText()).not.toMatch(/^\s*·/);
      const n = await box(net);
      expect(n.y).toBeGreaterThanOrEqual((await box(bar.locator('.mystall-sold-label'))).bottom);
      for (const tool of [bar.getByRole('button', { name: /^Filter/ }), bar.locator('summary')]) {
        const b = await box(tool);
        expect(b.y).toBeLessThan(n.bottom);
        expect(b.x).toBeGreaterThanOrEqual(n.right);
      }
    });

    test('empty Notifications: the buttons start where the words do', async ({ page }) => {
      await signedIn(page);
      await page.route(/\/api\/notifications(\?.*)?$/, (r) => r.fulfill(json({ items: [], unread: 0 })));
      await page.goto('/notifications');
      const title = await box(page.getByRole('heading', { name: 'Quiet so far' }));
      const [one, two] = [await box(page.locator('.acct-empty .btn').first()), await box(page.locator('.acct-empty .btn').last())];
      expect(Math.abs(one.x - title.x)).toBeLessThan(2);
      if (two.y > one.y + 4) expect(Math.abs(two.x - title.x)).toBeLessThan(2);
    });
  });
}
