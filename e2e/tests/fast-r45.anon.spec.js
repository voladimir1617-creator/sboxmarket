// @ts-check
const { test, expect } = require('@playwright/test');

// Pages ask for what they show, once, and never show an answer from before the
// person did something or one meant for another account.
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const HOUR = 3600_000;
const trade = (state) => ({ id: 7, state, itemName: 'Quick Hat', itemId: 11, price: 5, feeAmount: 0.1, buyerUserId: 9, sellerUserId: 3, counterpartyName: 'dave',
  counterpartyTradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=2&token=x', createdAt: Date.now() - HOUR, updatedAt: Date.now() - HOUR, expiresAt: Date.now() + 48 * HOUR });

/** Signed in, every answer made up; `asked` lists what was asked for. */
async function account(page, answers = {}) {
  const asked = [];
  page.on('request', (r) => { if (r.url().includes('/api/')) asked.push(`${r.method()} ${new URL(r.url()).pathname}`); });
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  for (const [url, body] of Object.entries({
    'auth/steam/me': ME, 'profile/me': { user: ME, accountStanding: { level: 'GOOD' } }, trades: [], listings: [],
    'offers/incoming*': [], 'offers/outgoing*': [], 'support/tickets': [], 'offers/counts': { incomingPending: 0, outgoingPending: 0, countersAwaiting: 0 },
    'profile/pending-actions': { total: 0 }, wallet: { balance: 12, currency: 'USD' }, 'wallet/transactions*': [], ...answers
  })) await page.route('**/api/' + url, typeof body === 'function' ? body : (r) => r.fulfill(json(body)));
  return { asked, times: (path) => asked.filter((x) => x === 'GET /api/' + path).length };
}

test('Trades and Offers ask for each thing once as they open', async ({ page }) => {
  const a = await account(page);
  for (const [path, ready] of [['/profile/trades', 'No trades yet'], ['/offers', 'No incoming offers yet']]) {
    a.asked.length = 0;
    await page.goto(path);
    await expect(page.getByText(ready).first()).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(1500);
    for (const what of ['trades', 'offers/counts', 'support/tickets', 'wallet', 'profile/pending-actions']) expect(a.times(what), `${path}: ${what}`).toBe(1);
  }
});

test('a shared answer is let go by a press, a write, another account and age', async ({ page }) => {
  let n = 0;
  let fail = false;
  await account(page, { 'shared-test': (r) => (fail ? r.fulfill({ status: 500, body: '{}' }) : r.fulfill(json(++n))) });
  await page.goto('/fees');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 20_000 });
  const ask = () => page.evaluate(async () => (await (await import('/js/api.js')).sharedRead('/api/shared-test')).json());
  const run = (/** @type {any} */ fn) => page.evaluate(fn);

  expect(await run(async () => {
    const { sharedRead } = await import('/js/api.js');
    return Promise.all([1, 2, 3].map(async () => (await sharedRead('/api/shared-test')).json()));
  })).toEqual([1, 1, 1]);
  expect(await ask()).toBe(1);

  await page.mouse.click(3, 700);                                    // a press
  expect(await ask()).toBe(2);
  await page.keyboard.press('Shift');                                // a key
  expect(await ask()).toBe(3);
  await run(() => fetch('/api/anything', { method: 'POST' }));       // a write
  expect(await ask()).toBe(4);
  // Asked for while a write is out: it may be from before it.
  expect(await run(async () => {
    const { sharedRead } = await import('/js/api.js');
    const write = fetch('/api/anything', { method: 'POST' });
    const during = await (await sharedRead('/api/shared-test')).json();
    await write;
    return [during, await (await sharedRead('/api/shared-test')).json()];
  })).toEqual([5, 6]);
  // The page looking up hearts and the cart by itself changes none of it.
  await run(() => fetch('/api/watchlist/bulk', { method: 'POST' }));
  expect(await ask()).toBe(6);

  // Another account in this browser: said by another tab, or found out here.
  const other = await page.context().newPage();
  await other.route('**/*', (r) => r.fulfill({ contentType: 'text/html', body: 'x' }));
  await other.goto('/x');
  await page.bringToFront();
  await ask();
  const had = n;
  expect(await ask()).toBe(had);
  await other.evaluate(() => localStorage.setItem('some_other_tab', '1'));
  await expect.poll(ask).toBe(had + 1);
  await other.close();
  await run(async () => { const m = await import('/js/api.js'); m.setMoneyUser(4); });
  expect(await ask()).toBeGreaterThan(had + 1);

  const seen = await ask();
  await run(() => { const real = Date.now; Date.now = () => real() + 6000; }); // six seconds on
  expect(await ask()).toBe(seen + 1);

  // A failure is asked again by the next one.
  fail = true;
  await page.keyboard.press('Shift');
  expect(await run(async () => (await (await import('/js/api.js')).sharedRead('/api/shared-test')).status)).toBe(500);
  fail = false;
  expect(await ask()).toBe(seen + 2);
});

test('Trades shows the step just taken, and what is asked before paying is asked afresh', async ({ page }) => {
  let state = 'PENDING_SELLER_ACCEPT';
  let balance = 12;
  await account(page, {
    trades: (r) => r.fulfill(json([trade(state)])), wallet: (r) => r.fulfill(json({ balance, currency: 'USD' })),
    'trades/7/accept': (r) => { state = 'PENDING_SELLER_SEND'; return r.fulfill(json(trade(state))); }
  });
  await page.goto('/profile/trades');
  const row = page.locator('#trade-7');
  const accept = row.getByRole('button', { name: /^Accept/ });
  await expect(accept).toBeVisible({ timeout: 20_000 });
  await accept.click();
  await expect(row.getByRole('button', { name: /^Mark sent/ })).toBeVisible();
  await expect(accept).toHaveCount(0);
  balance = 1;
  expect(await page.evaluate(async () => (await (await import('/js/api.js')).fetchWallet()).balance)).toBe(1);
});

test('pages without a market do not read it; the market, reached from them, does', async ({ page }) => {
  test.slow();
  const rows = [1, 2].map((id) => ({ id, price: 5, listingType: 'BUY_NOW', status: 'ACTIVE', sellerUserId: 9, item: { id, name: `Market Hat ${id}`, category: 'Hats', rarity: 'Standard' } }));
  const a = await account(page, { 'listings?*': rows, 'listings/my-stall*': [] });
  for (const path of ['/fees', '/sell', '/wallet', '/offers', '/profile/trades', '/me/stall', '/settings']) {
    await page.goto(path);
    await expect(page.locator('h1').first()).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(700);
    expect(a.times('listings'), path).toBe(0);
    expect(a.times('watchlist/counts'), path).toBe(0);
  }
  await page.goto('/fees');
  await page.getByRole('link', { name: 'Browse Market' }).first().click();
  await expect(page.getByText('Market Hat 1').first()).toBeVisible();
  expect(a.times('listings')).toBe(1);
  // The empty cart does show some of it.
  await page.goto('/cart');
  await expect(page.getByRole('region', { name: 'Listings on the market now' }).getByText('Market Hat 1')).toBeVisible({ timeout: 20_000 });
});

test('Sell, signed out, reads what is on sale only on the way down to it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  const reads = [];
  const pictures = [];
  page.on('request', (r) => {
    if (/\/api\/listings\?/.test(r.url())) reads.push(new URL(r.url()).searchParams);
    if (/economy\/image/.test(r.url())) pictures.push(r.url());
  });
  await page.goto('/sell');
  const live = page.locator('section[aria-labelledby="sell-door-live"]');
  await expect(live).toBeAttached({ timeout: 20_000 });
  await page.waitForTimeout(1000);
  expect(reads).toHaveLength(0);
  await live.scrollIntoViewIfNeeded();
  await expect(live.locator('.grid-card')).toHaveCount(6, { timeout: 15_000 });
  expect(reads).toHaveLength(1);
  expect(Number(reads[0].get('limit'))).toBeLessThanOrEqual(8);
  const names = await live.locator('.grid-card img.item-img').evaluateAll((i) => i.map((x) => /** @type {HTMLImageElement} */ (x).src));
  expect(new Set(names).size).toBe(names.length);
  for (const u of [...names, ...pictures]) expect(u).toMatch(/\/330x192$/);
});

test('the empty Offers page does not slide as it opens', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await account(page, { 'offers/incoming*': async (r) => { await new Promise((ok) => setTimeout(ok, 800)); await r.fulfill(json([])); } });
  await page.addInitScript(() => {
    const w = /** @type {any} */ (window);
    w.slid = 0;
    new PerformanceObserver((l) => l.getEntries().forEach((/** @type {any} */ e) => { if (!e.hadRecentInput) w.slid += e.value; })).observe({ type: 'layout-shift', buffered: true });
  });
  await page.goto('/offers');
  await expect(page.getByTestId('offers-skeleton')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('No incoming offers yet')).toBeVisible();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => /** @type {any} */ (window).slid)).toBeLessThan(0.02);
});

test('a page drawn from the account code names it in its head, and no file comes twice', async ({ page }) => {
  const files = [];
  page.on('request', (r) => { if (/\/js\/[\w-]+\.js/.test(r.url())) files.push(new URL(r.url()).pathname); });
  await page.goto('/fees');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(500);
  expect(files.filter((f, i) => files.indexOf(f) !== i)).toEqual([]);
  const named = await page.locator('head link[rel="modulepreload"][fetchpriority="low"]').evaluateAll((l) => l.map((x) => new URL(/** @type {HTMLLinkElement} */ (x).href).pathname));
  expect(named).toContain('/js/modals.js');
  expect(named).toContain('/js/account-nav.js');
});
