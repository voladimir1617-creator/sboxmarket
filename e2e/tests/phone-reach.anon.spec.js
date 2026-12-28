// @ts-check
const { test, expect } = require('@playwright/test');

// Phones and short windows: what a thumb needs is on screen and not under a bar,
// and nothing people type makes the page wider than the phone.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const HOUR = 3600_000;

/** Every read answered here; `me` signed in, or a guest. */
async function site(page, me = null) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(me
    ? { signedIn: true, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdefgh', sessionEpoch: 0, ...me } : { signedIn: false })));
}

/** One made-up item with these listings. */
async function item(page, listings, me = null) {
  await site(page, me);
  const it = { id: 5, name: 'Copy Hat', rarity: 'Standard', category: 'Hats', lowestPrice: 1, isListed: true, supply: 8 };
  const state = { rows: listings.map((l) => ({ status: 'ACTIVE', sellerName: 'seller' + l.id, sellerUserId: 800 + l.id, listedAt: Date.now() - 9000,
    bidCount: 0, currentBid: null, listingType: 'AUCTION', expiresAt: Date.now() + 2 * HOUR, item: it, ...l })) };
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: 500, currency: 'USD' })));
  await page.route('**/api/items/5', (r) => r.fulfill(json(it)));
  await page.route('**/api/bids/stream/*', (r) => r.fulfill({ status: 200, contentType: 'text/event-stream', body: 'event: replaced\ndata: x\n\n' }));
  await page.route('**/api/bids/listing/*', (r) => r.fulfill(json([])));
  await page.route('**/api/bids/my-active', (r) => r.fulfill(json([])));
  await page.route(/\/api\/listings\/\d+(\?|$)/, (r) => r.fulfill(json(state.rows.find((x) => x.id === Number(new URL(r.request().url()).pathname.split('/').pop())) || {})));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json(state.rows)));
  return state;
}

/** An item whose cheapest Buy Now copy is a person's, not user 1's own. */
async function sellersItem(page) {
  const rows = await (await page.request.get('/api/listings?limit=100')).json();
  const list = (Array.isArray(rows) ? rows : rows.items || rows.content).filter((x) => x.listingType === 'BUY_NOW').sort((a, b) => a.price - b.price);
  const l = list.find((x, i) => x.sellerUserId > 1 && list.findIndex((y) => y.item.id === x.item.id) === i);
  return l.item.id;
}

test.describe('phone', () => {
  test.use(phone);

  for (const height of [667, 844, 932]) {
    test(`Logout can be scrolled clear of the tab bar at ${height}`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height });
      await site(page, { id: 3, displayName: 'carol', role: 'ADMIN' });
      // Staff have two more rows, the longest the menu gets.
      await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
      await page.route('**/api/csr/check', (r) => r.fulfill(json({ csr: true })));
      await page.goto('/market');
      await page.locator('.user-chip').click();
      await expect(page.getByRole('menuitem', { name: 'Admin Panel' })).toBeAttached();
      await page.locator('#user-menu-panel').evaluate((e) => { e.scrollTop = e.scrollHeight; });
      const out = await page.getByRole('menuitem', { name: 'Logout' }).boundingBox();
      const bar = await page.locator('.csfloat-mobile-nav').boundingBox();
      expect(out.y + out.height).toBeLessThanOrEqual(bar.y);
    });
  }

  test('an auction has its bar: this copy, its bid and clock, and the way to the bid form', async ({ page }) => {
    await item(page, [{ id: 41, price: 1 }, { id: 42, price: 2, currentBid: 2.5, bidCount: 2, expiresAt: Date.now() + 3 * 24 * HOUR + 5000 }], { id: 9, displayName: 'Me' });
    await page.goto('/item/5');
    const bar = page.locator('.item-buy-bar');
    await expect(bar).toBeInViewport({ ratio: 1 });
    await expect(bar).toContainText('#41: Starting bid · 01:5');
    await expect(bar).toContainText('$1.00');
    await page.getByTestId('auction-copies').getByRole('button', { name: '#42' }).click();
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await expect(bar).toContainText('#42: Current bid · 3d left');
    await expect(bar).toContainText('$2.50');
    await bar.getByRole('button', { name: 'Go to bid' }).click();
    const field = page.getByLabel('Bid amount in US dollars');
    await expect(field).toBeFocused();
    await expect(field).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: 'Place Bid' })).toBeInViewport({ ratio: 1 });
    await expect(bar).toHaveCount(0);
  });

  test('a guest is taken to the form too', async ({ page }) => {
    await item(page, [{ id: 41, price: 1 }]);
    await page.goto('/item/5');
    await page.locator('.item-buy-bar').getByRole('button', { name: 'Go to bid' }).click();
    await expect(page.getByRole('button', { name: 'Sign in to bid' })).toBeFocused();
    await expect(page.getByRole('button', { name: 'Sign in to bid' })).toBeInViewport({ ratio: 1 });
  });

  test('no bid is offered on an auction of your own, nor once it has ended', async ({ page }) => {
    await item(page, [{ id: 41, price: 1, sellerUserId: 9 }], { id: 9, displayName: 'Me' });
    await page.goto('/item/5');
    await expect(page.locator('.auction-panel')).toBeAttached();
    await page.waitForTimeout(600);
    await expect(page.locator('.item-buy-bar')).toHaveCount(0);

    const state = await item(page, [{ id: 43, price: 1, expiresAt: Date.now() + 5000 }], { id: 9, displayName: 'Me' });
    await page.goto('/item/5');
    await expect(page.locator('.item-buy-bar')).toBeVisible();
    state.rows[0].status = 'EXPIRED';
    await expect(page.locator('.item-buy-bar')).toHaveCount(0, { timeout: 10_000 });
  });

  test('an auction beside a Buy Now copy keeps the one Buy bar', async ({ page }) => {
    await item(page, [{ id: 40, price: 3, listingType: 'BUY_NOW', expiresAt: null }, { id: 41, price: 1 }], { id: 9, displayName: 'Me' });
    await page.goto('/item/5');
    // Buy itself is on the first screen; the bar comes once it has scrolled off.
    await expect(page.locator('.item-rail-actions-buy')).toBeInViewport({ ratio: 1 });
    await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
    await expect(page.locator('.item-buy-bar')).toHaveCount(1);
    await expect(page.locator('.item-buy-bar')).toContainText('Buy now');
  });

  for (const [price, steps] of [[0.75, ['Min', '+10%', '+$0.10', '+$0.25']], [56, ['Min', '+$2.50', '+$5', '+10%']], [2000, ['Min', '+$50', '+$100', '+10%']]]) {
    test(`quick bids fit a $${price} item`, async ({ page }) => {
      await item(page, [{ id: 41, price }], { id: 9, displayName: 'Me' });
      await page.goto('/item/5');
      await expect(page.locator('.auction-bid-form .price-suggest-chip-label')).toHaveText(/** @type {string[]} */ (steps));
    });
  }

  // Real pages of the demo data, with every person's name and typed text
  // swapped for one long word on the way in.
  test('eighty letters without a space never widen a page', async ({ page }) => {
    test.setTimeout(120_000);
    const login = await page.goto('/api/auth/steam/dev-login?userId=1&next=/');
    test.skip(!login || login.status() >= 400, 'needs dev sign-in');
    await page.goto('/item/' + (await sellersItem(page)));
    await page.locator('.item-rail-actions button', { hasText: /cart/i }).first().click();
    await expect(page.locator('.item-rail-actions')).toContainText(/in cart/i);
    const word = 'W'.repeat(80);
    const typed = /"(displayName|sellerName|buyerName|ownerName|username|fromDisplayName|counterpartyName|stallBio|message|sellerReply|subject|authorName|comment|description|label)":"[^"]*"/g;
    await page.route('**/api/**', async (r) => {
      const url = r.request().url();
      if (r.request().method() !== 'GET' || /stream|events/.test(url)) return r.continue();
      // A read the page has already left behind has no answer to change.
      const res = await r.fetch().catch(() => null);
      const text = res && await res.text().catch(() => null);
      if (!res || text == null) return r.abort().catch(() => {});
      if (!/json/.test(res.headers()['content-type'] || '')) return r.fulfill({ response: res }).catch(() => {});
      let body = text.replace(typed, (_, k) => `"${k}":"${word}"`);
      if (/\/api\/loadouts/.test(url)) body = body.replace(/"name":"[^"]*"/g, `"name":"${word}"`);
      return r.fulfill({ response: res, body }).catch(() => {});
    });
    const ticket = { id: 7, userId: 1, username: word, subject: word, category: 'OTHER', status: 'WAITING_USER', createdAt: Date.now(), updatedAt: Date.now() };
    await page.route('**/api/support/tickets', (r) => r.fulfill(json([ticket])));
    await page.route('**/api/support/tickets/7', (r) => r.fulfill(json({ ticket, messages: [{ id: 1, author: 'USER', authorName: word, body: word, createdAt: Date.now() }, { id: 2, author: 'STAFF', authorName: word, body: word, createdAt: Date.now() }] })));
    await page.route('**/api/offers/incoming**', (r) => r.fulfill(json([{ id: 3, status: 'PENDING', author: 'BUYER', amount: 1, askingPrice: 2, itemId: 12, itemName: word, buyerUserId: 2, buyerName: word, sellerUserId: 1, message: word, createdAt: Date.now(), expiresAt: Date.now() + HOUR }])));
    await page.route('**/api/profile/api-keys**', (r) => r.fulfill(json([{ id: 1, label: word, publicPrefix: 'sbx', scope: 'RO', createdAt: Date.now() }])));
    const wide = {};
    for (const path of ['/loadout', '/loadout/1', '/stall/2', '/cart', '/wallet', '/offers/incoming', '/support', '/support?ticket=7', '/profile/developers', '/profile/transactions', '/item/5', '/market?search=' + 'q'.repeat(60)]) {
      await page.goto(path);
      await expect(page.locator('h1').first()).toBeAttached({ timeout: 15_000 });
      await page.waitForTimeout(900);
      const w = await page.evaluate(() => window.innerWidth);
      if (w !== 390) wide[path] = w;
      const tabs = await page.locator('.csfloat-mobile-nav').boundingBox();
      if (Math.round(tabs.width) !== 390) wide[path] = 'tab bar ' + tabs.width;
    }
    expect(wide).toEqual({});
  });

  // Was: the table scrolled sideways and glowed at its edge until the last column showed.
  test('a staff table fits the screen, with every column named and every button in reach', async ({ page }) => {
    await site(page, { id: 3, displayName: 'carol', role: 'ADMIN' });
    await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
    await page.route('**/api/admin/users**', (r) => r.fulfill(json([4, 5, 6].map((id) => ({ id, displayName: 'user ' + id, steamId64: '7656120225523273' + id, role: 'USER', createdAt: 1 })))));
    await page.goto('/admin?tab=users');
    const table = page.locator('.db-table').first();
    await expect(table).toBeVisible({ timeout: 15_000 });
    expect(await table.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
    const width = page.viewportSize().width;
    const buttons = table.locator('tbody tr').first().getByRole('button');
    expect(await buttons.count()).toBeGreaterThan(4);
    for (const b of await buttons.all()) {
      const r = await b.boundingBox();
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.x + r.width).toBeLessThanOrEqual(width);
      expect(r.height).toBeGreaterThanOrEqual(40);
    }
    const shown = await table.locator('td[data-label]').first().evaluate((e) => getComputedStyle(e, '::before').content);
    expect(shown).toBe('"Steam ID"');
  });
});

test.describe('200% zoom on a laptop', () => {
  test.use({ viewport: { width: 640, height: 450 } });
  test('the header and the cart bar leave the screen to the page', async ({ page }) => {
    await page.goto('/market');
    await page.locator('.grid-cart-btn').first().evaluate((b) => /** @type {HTMLElement} */ (b).click());
    await expect(page.locator('.cart-tray')).toBeAttached();
    await page.evaluate(() => window.scrollTo({ top: 900, behavior: 'instant' }));
    await expect(page.locator('.nav')).not.toBeInViewport();
    await expect(page.locator('.csfloat-subnav')).not.toBeInViewport();
    await expect(page.locator('.cart-tray')).toBeHidden();
    // A window of ordinary height keeps all three.
    await page.setViewportSize({ width: 640, height: 800 });
    await expect(page.locator('.nav')).toBeInViewport();
    await expect(page.locator('.csfloat-subnav')).toBeInViewport();
    await expect(page.locator('.cart-tray')).toBeVisible();
  });
});

test('small links are at least 24px tall', async ({ page }) => {
  const h = async (sel) => {
    await expect(page.locator(sel).first()).toBeVisible({ timeout: 15_000 });
    return (await page.locator(sel).first().boundingBox()).height;
  };
  await page.goto('/item/5');
  expect(await h('a.modal-name-rarity')).toBeGreaterThanOrEqual(24);
  await page.goto('/loadout/1');
  expect(await h('.loadout-slot-name a')).toBeGreaterThanOrEqual(24);
  await page.goto('/db');
  expect(await h('.db-listed input')).toBeGreaterThanOrEqual(24);
  await page.goto('/item/' + (await sellersItem(page)));
  await page.locator('.item-rail-actions button', { hasText: /cart/i }).first().click();
  await page.goto('/cart');
  expect(await h('.cart-id a')).toBeGreaterThanOrEqual(24);
});

test('the counts on the transaction filters are readable', async ({ page }) => {
  await site(page, { id: 3, displayName: 'carol' });
  await page.route('**/api/wallet/transactions**', (r) => r.fulfill(json([{ id: 1, type: 'DEPOSIT', status: 'COMPLETED', amount: 5, createdAt: Date.now(), description: 'Deposit' }])));
  await page.goto('/profile/transactions');
  const n = page.getByRole('group', { name: 'Transaction type' }).getByRole('button', { name: /^Credits/ }).locator('span');
  await expect(n).toHaveText('· 1', { timeout: 15_000 });
  const c = await n.evaluate((e) => ({ o: getComputedStyle(e).opacity, c: getComputedStyle(e).color, want: (() => { const s = document.createElement('i'); s.style.color = 'var(--ink-4)'; e.append(s); const v = getComputedStyle(s).color; s.remove(); return v; })() }));
  expect(c).toEqual({ o: '1', c: c.want, want: c.want });
});
