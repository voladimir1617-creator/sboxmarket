// @ts-check
const { test, expect } = require('@playwright/test');
const { gate } = require('./steady');

// Figures that disagreed, and page parts that arrived late and pushed the rest down.
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const HOUR = 3600_000;
const now = Date.now();
const late = (body, ms) => (r) => new Promise((ok) => setTimeout(ok, ms)).then(() => r.fulfill(json(body)));
const trade = (id, state, over = {}) => ({ id, state, itemName: 'Red Beanie', itemId: 11, price: 5, buyerUserId: 3, sellerUserId: 9, counterpartyName: 'dave', createdAt: now - 5 * HOUR, updatedAt: now - 5 * HOUR, ...over });

async function signedIn(page, { consent = true } = {}) {
  if (consent) await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/trades', (r) => r.fulfill(json([])));
  await page.route(/\/api\/notifications/, (r) => r.fulfill(json({ items: [], unread: 0 })));
}

test('"Under" quotes the money free to spend, not what is held for auctions', async ({ page }) => {
  await signedIn(page);
  let wallet = { id: 1, loggedIn: true, balance: 100, bidsAmount: 69.5, currency: 'USD' };
  await page.route(/\/api\/wallet(\?|$)/, (r) => r.fulfill(json(wallet)));
  let asked = 0;
  await page.route((u) => u.pathname === '/api/listings', (r) => { asked += 1; return r.fulfill(json([])); });
  await page.goto('/market');
  const chip = page.getByRole('button', { name: /^Under / });
  await expect(chip).toHaveText(/30\.50/, { timeout: 20_000 });
  await chip.click();
  await expect(page).toHaveURL(/aff=1/);

  // A new leading bid changes what is free though the balance stays put.
  const before = asked;
  wallet = { ...wallet, bidsAmount: 80 };
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('sb:wallet-changed')));
  await expect(chip).toHaveText(/20\.00/);
  await expect.poll(() => asked).toBeGreaterThan(before);
});

test('the account menu and the header count the same offers', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/offers/counts', (r) => r.fulfill(json({ incomingPending: 3, outgoingPending: 2, countersAwaiting: 1 })));
  await page.goto('/wallet');
  await expect(page.locator('.acct-nav').getByText(/^Offers\s*4$/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('link', { name: 'Offers (4 pending)' })).toBeAttached();
});

test('the parts of the trades summary add up to its total, and "open" is what the Open filter shows', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/profile/me', (r) => r.fulfill(json({ user: { ...ME }, accountStanding: { level: 'GOOD' } })));
  await page.route('**/api/trades', (r) => r.fulfill(json([
    trade(1, 'PENDING_SELLER_SEND'), trade(2, 'DISPUTED'), trade(3, 'DISPUTED'), trade(4, 'VERIFIED'), trade(5, 'CANCELLED')])));
  await page.goto('/profile/trades');
  const chips = page.locator('.trade-summary-chips');
  for (const [n, label] of [[5, 'total'], [3, 'open, 2 disputed'], [1, 'verified'], [1, 'cancelled']]) {
    await expect(chips.locator('.trade-summary-chip').filter({ hasText: label }).first()).toHaveText(new RegExp(`^${n}\\s*${label}$`), { timeout: 20_000 });
  }
  await expect(chips.locator('.trade-summary-chip')).toHaveCount(5); // and what was paid
  await expect(chips).toContainText('paid, finished trades');
  await page.getByRole('group', { name: 'Trade state' }).getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.locator('.trade-row')).toHaveCount(3);
});

const known = (page) => page.waitForFunction(() => localStorage.getItem('sb_trade_wait'));
const LATE = { itemName: 'Wizard Hat of the Long Winter Evening' };

for (const [width, height] of [[1440, 900], [820, 1180], [390, 844], [844, 390]]) {
  test(`${width}x${height}: a trade reminder that comes late moves nothing and is read in full`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await signedIn(page);
    await page.route('**/api/trades', late([trade(41, 'PENDING_BUYER_CONFIRM', LATE)], 2500));
    await page.goto('/market');
    const nav = page.locator('nav.nav');
    const title = page.locator('.csfloat-subnav');
    await expect(title).toBeVisible({ timeout: 20_000 });
    const nudge = page.locator('.pending-trade-nudge');
    await expect(nudge).toHaveCount(0);
    const at = async () => [(await nav.boundingBox())?.y, (await title.boundingBox())?.y];
    let before = await at();
    // News on a page already drawn waits for the next page.
    await known(page);
    await page.waitForTimeout(200);
    expect(await at()).toEqual(before);
    await expect(nudge).toHaveCount(0);

    // That page has the line from its first paint, before the answer (now two trades).
    await page.unroute('**/api/trades');
    await page.route('**/api/trades', late([trade(41, 'PENDING_BUYER_CONFIRM', LATE), trade(42, 'PENDING_BUYER_CONFIRM', LATE)], 2500));
    await page.addInitScript(() => {
      window['navY'] = [];
      const look = () => { const n = document.querySelector('.nav'); if (n && !window.scrollY) window['navY'].push(Math.round(n.getBoundingClientRect().top)); requestAnimationFrame(look); };
      requestAnimationFrame(look);
    });
    await page.reload();
    await expect(nudge).toContainText('Confirm your trade', { timeout: 20_000 });
    await expect(title).toBeVisible();
    before = await at();
    await expect(nudge).toContainText('2 trades have waited over 2 hours for you to act');
    expect(await at()).toEqual(before);
    // Same place in every frame, the loading shapes included.
    expect(await page.evaluate(() => [...new Set(window['navY'])])).toEqual([before[0]]);
    await expect(nudge).toBeInViewport({ ratio: 1 });
    const cut = await nudge.evaluate((n) => [n, ...n.querySelectorAll('*')].filter((e) => (e.scrollWidth > e.clientWidth + 1 || (e === n && e.scrollHeight > e.clientHeight + 1)) && getComputedStyle(e).display !== 'inline').length);
    expect(cut).toBe(0);
    // It is over nothing: the header starts where it ends.
    const box = await nudge.boundingBox();
    expect(Math.abs((box?.y || 0) + (box?.height || 0) - (before[0] || 0))).toBeLessThanOrEqual(1);
    // Its controls are not under anything.
    for (const c of [nudge.getByRole('link', { name: 'Open trades' }), nudge.getByRole('button', { name: 'Dismiss reminder' })]) await c.click({ trial: true });
  });
}

test('one reminder counts the waiting trades, one dismissal ends it, and the Trades page has none', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/profile/me', (r) => r.fulfill(json({ user: { ...ME }, accountStanding: { level: 'GOOD' } })));
  let rows = [1, 2, 3, 4, 5].map((id) => trade(id, 'PENDING_BUYER_CONFIRM'));
  await page.route('**/api/trades', (r) => r.fulfill(json(rows)));
  await page.goto('/profile/trades');
  await known(page);
  await page.reload();
  await expect(page.locator('#trade-1')).toBeVisible({ timeout: 20_000 });
  const nudge = page.locator('.pending-trade-nudge');
  await expect(nudge).toHaveCount(0);
  await page.goto('/market');
  await expect(nudge).toContainText('5 trades have waited over 2 hours for you to act', { timeout: 20_000 });
  await nudge.getByRole('button', { name: 'Dismiss reminder' }).click();
  await expect(nudge).toHaveCount(0);
  const answer = page.waitForResponse('**/api/trades');
  await page.goto('/wallet');
  await answer;
  await expect(page.locator('.acct-nav')).toBeVisible({ timeout: 20_000 });
  await expect(nudge).toHaveCount(0);
  // A trade that is new since then is worth a new line.
  rows = [...rows, trade(6, 'PENDING_BUYER_CONFIRM')];
  await page.reload();
  await known(page);
  await page.goto('/market');
  await expect(nudge).toContainText('6 trades have waited over 2 hours for you to act', { timeout: 20_000 });
});

test('phone on its side: dismissing the reminder does not throw the page back to the top', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await signedIn(page);
  await page.route('**/api/trades', (r) => r.fulfill(json([trade(41, 'PENDING_BUYER_CONFIRM')])));
  await page.goto('/market');
  await known(page);
  await page.reload();
  const close = page.getByRole('button', { name: 'Dismiss reminder' });
  await expect(close).toBeVisible({ timeout: 20_000 });
  await close.focus();
  await page.evaluate(() => window.scrollTo({ top: 300, behavior: 'instant' }));
  const y = await page.evaluate(() => window.scrollY);
  expect(y).toBeGreaterThan(100);
  // By keyboard: the line is up at the head of the page.
  await close.evaluate((b) => /** @type {HTMLElement} */ (b).click());
  await expect(page.locator('.nav-logo')).toBeFocused();
  // What is being read stays put; the page is only shorter by the line.
  expect(Math.abs(await page.evaluate(() => window.scrollY) - y)).toBeLessThanOrEqual(45);
});

test('a countdown of whole days leaves out the empty hours', async ({ page }) => {
  await signedIn(page);
  const row = (id, ms) => ({ id, price: 5, currentBid: 5, listingType: 'AUCTION', status: 'ACTIVE', listedAt: 1, expiresAt: Date.now() + ms, sellerName: 's', item: { id: 1000 + id, name: `Hat ${id}`, category: 'Hats', rarity: 'Standard' } });
  await page.route((u) => u.pathname === '/api/listings', (r) => r.fulfill(json([row(1, 24 * HOUR + 600_000), row(2, 26 * HOUR + 600_000)])));
  await page.goto('/market');
  const card = (n) => page.locator('.grid-card').filter({ hasText: `Hat ${n}` });
  await expect(card(2)).toContainText('1d 2h', { timeout: 20_000 });
  await expect(card(1)).toContainText('1d');
  await expect(card(1)).not.toContainText('0h');
});

for (const n of [9, 2]) {
  test(`the first visit to ${n} offers does not move the list when they arrive`, async ({ page }) => {
    await signedIn(page);
    const rows = Array.from({ length: n }, (_, i) => ({ id: i + 1, listingId: i + 1, itemId: 5, itemName: `Hat ${i + 1}`, amount: 4, askingPrice: 5, status: 'PENDING', author: 'BUYER', buyerUserId: 9, buyerName: 'dave', sellerUserId: 3, createdAt: now - 1000 }));
    const answer = gate();
    await page.route(/\/api\/offers\/incoming/, async (r) => { await answer.wait; await r.fulfill(json(rows)); });
    await page.route(/\/api\/offers\/outgoing/, (r) => r.fulfill(json([])));
    await page.goto('/offers');
    const top = async () => (await page.locator('.offer-row').first().boundingBox())?.y || 0;
    await expect(page.getByTestId('offers-skeleton')).toBeVisible({ timeout: 20_000 });
    const before = await top();
    answer.open();
    await expect(page.locator('.offer-row')).toHaveCount(n);
    expect(Math.abs(await top() - before)).toBeLessThanOrEqual(2);
  });
}
