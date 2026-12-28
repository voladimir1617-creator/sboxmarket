// @ts-check
// Six things on the account pages that looked wrong or lost the keyboard.
// Every answer is given here, so nothing on the test server changes.
const { test, expect } = require('@playwright/test');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0,
  tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const LONG = 'Founders Edition Reinforced Tactical Welding Helmet With Tinted Visor (2026)';
const NOW = Date.now();
const hat = (id, name) => ({ id, name, category: 'Hats', rarity: 'Standard', lowestPrice: 3 });

async function signedIn(page) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 100 })));
}
const box = async (l) => { const b = await l.boundingBox(); if (!b) throw new Error('not drawn'); return b; };

for (const width of [1440, 1920]) {
  test(`one long name in the cart menu keeps every price and remove button in the panel at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await signedIn(page);
    const lines = [[990001, LONG], [990002, 'Red Hat']];
    await page.addInitScript((ls) => {
      localStorage.setItem('sb_cart', JSON.stringify(ls.map(([id, name]) => ({ id, itemId: 4, name, price: 2.5, thumb: null }))));
      localStorage.setItem('sb_cart_synced:1', '1');
    }, lines);
    await page.route('**/api/cart', (r) => r.fulfill(json(lines.map(([id]) => id))));
    for (const [id, name] of lines) {
      await page.route(`**/api/listings/${id}`, (r) => r.fulfill(json({ id, price: 2.5, status: 'ACTIVE', listingType: 'BUY_NOW', sellerUserId: 2, sellerName: 'bob', item: hat(4, String(name)) })));
    }
    await page.goto('/faq');
    await page.locator('.nav-cart-wrap > a').hover({ timeout: 20_000 });
    const panel = page.getByRole('dialog', { name: 'Cart preview' });
    await expect(panel.locator('.main-row')).toHaveCount(2);
    const p = await box(panel);
    for (const cell of [...await panel.locator('.cart-mini-price').all(), ...await panel.locator('.remove').all()]) {
      const b = await box(cell);
      expect(b.x + b.width).toBeLessThanOrEqual(p.x + p.width);
    }
    const name = panel.locator('.cart-mini-name').first();
    expect(await name.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true);
  });
}

// The answer below is the server's own (SteamInventoryController): the new
// listing's id comes as `listingId`, never `id`.
for (const held of [true, false]) {
  test(`listing by keyboard keeps the focus when the item ${held ? 'waits for the bot' : 'goes live at once'}`, async ({ page }) => {
    await signedIn(page);
    const rows = [1, 2].map((i) => ({ assetId: '10' + i, assetIds: ['10' + i], quantity: 1, listedCount: 0, listableQuantity: 1, listableAssetIds: ['10' + i],
      name: 'Fake Hat ' + i, category: 'Hats', rarity: 'Standard', tradable: true, marketable: true, catalogueId: 1000 + i, suggestedPrice: 5 }));
    let left = rows;
    await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ count: left.length, items: left })));
    await page.route('**/api/listings/item/*', (r) => r.fulfill(json([])));
    await page.route('**/api/items/*/recent-sales', (r) => r.fulfill(json([])));
    await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([])));
    await page.route('**/api/listings/my-stall/pending-escrow', (r) => r.fulfill(json(held ? [{ listing: { id: 501, price: 5, item: hat(9, 'Fake Hat 1') },
      escrow: { custodyState: 'AWAITING_DEPOSIT', offerSent: true, message: 'Waiting.', botSteamId: '1', botName: 'bot', securityCode: 'V6EN' } }] : [])));
    await page.route('**/api/steam/list', (r) => { left = rows.slice(1); return r.fulfill(json({ listingId: 501, itemId: 1001, price: 5, hidden: false,
      status: held ? 'PENDING_ESCROW' : 'ACTIVE', escrowPending: held, depositOfferSent: held ? true : null, listingType: 'BUY_NOW' })); });
    await page.goto('/sell');
    const pick = page.getByRole('button', { name: /^List Fake Hat 1.* for sale/ });
    await pick.focus({ timeout: 20_000 });
    await page.keyboard.press('Enter');
    await expect(page.getByLabel('Asking price')).toBeFocused();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('5');
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press('Tab');
      if (await page.evaluate(() => document.activeElement?.textContent?.startsWith('List for Sale'))) break;
    }
    await page.keyboard.press('Enter');
    if (held) await expect(page).toHaveURL(/\/me\/stall/);
    const target = held ? page.locator('.stall-held-row[data-listing-id="501"]') : page.locator('.sell-source-tabs .offer-tab[aria-pressed="true"]');
    await expect(target).toBeFocused();
    // Still there once the pages behind have re-read their lists.
    await page.waitForTimeout(1500);
    await expect(target).toBeFocused();
  });
}

// The last item to list: the Steam tab empties behind the form.
test('listing the last item by keyboard, past the low price question, keeps the focus', async ({ page }) => {
  await signedIn(page);
  let left = [{ assetId: '101', assetIds: ['101'], quantity: 1, listedCount: 0, listableQuantity: 1, listableAssetIds: ['101'],
    name: 'Fake Hat 1', category: 'Hats', rarity: 'Standard', tradable: true, marketable: true, catalogueId: 1001, suggestedPrice: 50, steamPrice: 50 }];
  await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ count: left.length, items: left })));
  await page.route('**/api/listings/item/*', (r) => r.fulfill(json([])));
  await page.route('**/api/items/*/recent-sales', (r) => r.fulfill(json([])));
  await page.route('**/api/steam/list', (r) => { left = []; return r.fulfill(json({ listingId: 501, itemId: 1001, price: 5, status: 'ACTIVE', escrowPending: false, listingType: 'BUY_NOW' })); });
  await page.goto('/sell');
  await page.getByRole('button', { name: /^List Fake Hat 1.* for sale/ }).focus({ timeout: 20_000 });
  await page.keyboard.press('Enter');
  await page.getByLabel('Asking price').fill('5');
  await page.getByRole('button', { name: 'List for Sale' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('dialog.ask')).toBeVisible();
  await page.locator('dialog.ask .ask-confirm').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Listed "Fake Hat 1" for $5.00')).toBeVisible();
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');
});

for (const [path, role, what] of [['/admin', 'admin', 'the admin panel'], ['/csr', 'csr', 'the customer service panel']]) {
  test(`${path} says it is checking, says a failed check failed, and only then refuses`, async ({ page }) => {
    await signedIn(page);
    /** @type {(v?: unknown) => void} */
    let answer = () => {};
    const slow = new Promise((ok) => { answer = ok; });
    let status = 500;
    await page.route(`**/api/${role}/check`, async (r) => { await slow; await r.fulfill(json({ [role]: false }, status)); });
    await page.goto(path);
    await expect(page.getByRole('status', { name: 'Checking your access' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('Staff access only')).toHaveCount(0);
    answer();
    const card = page.getByRole('alert').filter({ hasText: "Couldn't check your access" });
    await expect(card).toContainText(what);
    await expect(page.getByText('Staff access only')).toHaveCount(0);
    status = 200;
    await card.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByRole('heading', { name: 'Staff access only' })).toBeVisible();
  });
}

test('the wallet page keeps the account menu in place while its balance loads, and when that fails', async ({ page }) => {
  await signedIn(page);
  /** @type {(v?: unknown) => void} */
  let answer = () => {};
  const slow = new Promise((ok) => { answer = ok; });
  let status = 500;
  await page.route('**/api/wallet', async (r) => { await slow; await r.fulfill(json({ balance: 100 }, status)); });
  await page.goto('/wallet');
  const here = page.locator('.acct-link[aria-current="page"]');
  await expect(here).toHaveText('Wallet', { timeout: 20_000 });
  const before = await box(here);
  answer();
  const card = page.getByRole('alert').filter({ hasText: "Couldn't load your wallet" });
  await expect(card).toBeVisible();
  expect(await box(here)).toEqual(before);
  status = 200;
  await card.getByRole('button', { name: 'Retry' }).click();
  await expect(page.locator('.wallet-hero-balance')).toHaveText('$100.00');
  expect(await box(here)).toEqual(before);
});

test('a page that could not load looks the same everywhere: one message, one blue Retry, no indent', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/**', (r) => (/auth\/steam\/me|\/api\/wallet$/.test(r.request().url()) ? r.fallback() : r.fulfill(json({ code: 'INTERNAL', message: 'boom' }, 500))));
  const looks = [];
  for (const path of ['/profile/trades', '/offers', '/me/stall', '/support', '/profile/reviews', '/notifications', '/loadouts', '/database']) {
    await page.goto(path);
    const card = page.getByRole('alert').filter({ hasText: /Couldn.t load/ });
    await expect(card, path).toHaveCount(1, { timeout: 20_000 });
    await expect(page.getByRole('main').or(page.locator('body')).first().getByRole('button', { name: 'Retry', exact: true }), path).toHaveCount(1);
    looks.push(await card.evaluate((c) => {
      const t = /** @type {Element} */ (c.querySelector('[role="heading"]')), b = /** @type {Element} */ (c.querySelector('button'));
      const s = getComputedStyle(b), left = c.getBoundingClientRect().left;
      return [getComputedStyle(t).fontSize, s.backgroundColor, s.color, s.height,
        Math.round(t.getBoundingClientRect().left - left), Math.round(b.getBoundingClientRect().left - left),
        Math.round(b.getBoundingClientRect().top - /** @type {Element} */ (c.querySelector('.empty-state-sub')).getBoundingClientRect().bottom), !!c.querySelector('.empty-icon')].join(' ');
    }));
  }
  expect(new Set(looks).size, looks.join('\n')).toBe(1);
});

test('a seller page at tablet width: whole figures level with each other, search and sort beside the filters', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.goto('/stall/2');
  const vals = page.locator('.stall-stat-grid .stall-stat-val');
  await expect(vals.first()).toBeVisible({ timeout: 20_000 });
  const cells = await vals.evaluateAll((l) => l.map((e) => ({ y: Math.round(e.getBoundingClientRect().y), h: e.getBoundingClientRect().height })));
  // Four at most, on one row, each figure on one line.
  expect(cells.length).toBeLessThanOrEqual(4);
  expect(new Set(cells.map((c) => c.y)).size).toBe(1);
  expect(Math.max(...cells.map((c) => c.h))).toBeLessThan(40);
  const search = await box(page.locator('.stall-filter-row .stall-search'));
  const sort = await box(page.locator('.stall-filter-row .sort-select'));
  expect(Math.abs(search.y - sort.y)).toBeLessThanOrEqual(2);
});
