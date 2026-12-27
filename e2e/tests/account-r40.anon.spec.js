// @ts-check
const { test, expect, devices } = require('@playwright/test');

// A phone, an account with history: find what waits on you, and trust the counts
// after another tab, a sleep or a lost signal changed them.
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const HOUR = 3600_000;
const now = Date.now();
const trade = (id, state, over = {}) => ({ id, state, itemName: `Hat ${id}`, itemId: 11, price: 5, feeAmount: 0.1, buyerUserId: 3, sellerUserId: 9, counterpartyName: 'dave',
  createdAt: now - id * HOUR, updatedAt: now - id * HOUR, expiresAt: now + 48 * HOUR, ...over });
const offer = (id, over = {}) => ({ id, listingId: 7, itemId: 11, itemName: `Cap ${id}`, amount: 4, askingPrice: 5, status: 'PENDING', author: 'BUYER',
  buyerUserId: 9, sellerUserId: 3, buyerName: 'dave', sellerName: 'dave', createdAt: now - HOUR, updatedAt: now - HOUR, expiresAt: now + 48 * HOUR, ...over });
const note = (id, read) => ({ id, kind: 'TRADE_VERIFIED', title: `Trade settled ${id}`, body: 'Done', path: '/wallet', read, createdAt: now - id * HOUR });

const { defaultBrowserType, ...phone } = devices['Pixel 5'];
test.use({ ...phone, viewport: { width: 390, height: 844 } });

/** `s` is what the server holds; a test changes it as another tab would. */
async function account(page, s) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  const waits = () => s.trades.filter(t => (t.sellerUserId === 3 && /SELLER/.test(t.state)) || (t.buyerUserId === 3 && t.state === 'PENDING_BUYER_CONFIRM')).length;
  const pending = () => s.incoming.filter(o => o.status === 'PENDING').length;
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/profile/me', (r) => r.fulfill(json({ user: ME, accountStanding: { level: 'GOOD' } })));
  await page.route('**/api/profile/pending-actions', (r) => r.fulfill(json({ total: waits() + pending(), buyerTrades: waits(), incomingOffers: pending() })));
  await page.route('**/api/trades', (r) => (s.down ? r.abort() : r.fulfill(json(s.trades))));
  await page.route('**/api/offers/counts', (r) => r.fulfill(json({ incomingPending: pending(), outgoingPending: 0, countersAwaiting: 0 })));
  await page.route('**/api/offers/incoming*', (r) => (s.down ? r.abort() : r.fulfill(json(s.incoming))));
  await page.route('**/api/offers/outgoing*', (r) => (s.down ? r.abort() : r.fulfill(json(s.outgoing || []))));
  await page.route('**/api/support/tickets', (r) => r.fulfill(json([])));
  const unread = () => s.notes.filter(n => !n.read).length;
  await page.route(/\/api\/notifications(\?|$)/, (r) => r.fulfill(json({ items: s.notes, unread: unread() })));
  await page.route('**/api/notifications/unread-count', (r) => r.fulfill(json({ unread: unread() })));
}
const state = (over = {}) => ({ trades: [], incoming: [], notes: [], ...over });
const show = (page, v) => page.evaluate((v) => {
  Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
  Object.defineProperty(document, 'hidden', { value: v === 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}, v);
const strip = (page, name) => page.locator('.acct-nav :is(a, button)').filter({ hasText: new RegExp(`^${name}`) });

test('Trades: "Waiting for you" lists the trades its count means, among thirty', async ({ page }) => {
  const s = state({ trades: Array.from({ length: 30 }, (_, i) => trade(i + 1, i % 5 ? 'VERIFIED' : 'CANCELLED')) });
  s.trades[20] = trade(21, 'PENDING_BUYER_CONFIRM');
  s.trades[25] = trade(26, 'PENDING_SELLER_ACCEPT', { buyerUserId: 9, sellerUserId: 3 });
  s.trades[2] = trade(3, 'PENDING_SELLER_SEND'); // the other side's step
  await account(page, s);
  await page.goto('/profile/trades');
  await expect(strip(page, 'Trades')).toHaveText(/2$/, { timeout: 20_000 });
  const chip = page.getByRole('group', { name: 'Trade state' }).getByRole('button', { name: /^Waiting for you\s*2$/ });
  await expect(chip).toBeInViewport({ ratio: 1 });
  await chip.tap();
  await expect(page.locator('.trade-row')).toHaveCount(2);
  await expect(page.locator('.trade-row').first()).toContainText('Hat 21');
  await expect(page).toHaveURL(/state=waiting/);
  // Both done elsewhere: the list says so, and the way back is one tap.
  s.trades[20] = trade(21, 'VERIFIED'); s.trades[25] = trade(26, 'CANCELLED');
  await show(page, 'visible');
  await expect(page.getByText('Nothing is waiting for you.')).toBeVisible();
  await expect(strip(page, 'Trades')).toHaveText('Trades');
  await page.getByRole('button', { name: 'Show all trades' }).tap();
  await expect(page.locator('.trade-row')).toHaveCount(30);
  await expect(chip).toHaveCount(0);
});

for (const path of ['/offers', '/profile/offers']) {
  test(`${path}: after the phone slept, an offer answered elsewhere is gone from the list and every count`, async ({ page }) => {
    const s = state({ incoming: [offer(1), offer(2)] });
    await account(page, s);
    await page.goto(path);
    await expect(page.getByRole('button', { name: /Accept/ })).toHaveCount(2, { timeout: 20_000 });
    await show(page, 'hidden');
    s.incoming = [offer(1), offer(2, { status: 'CANCELLED' })];
    await show(page, 'visible');
    await expect(page.getByRole('button', { name: /Accept/ })).toHaveCount(1);
    await expect(strip(page, 'Offers')).toHaveText(/1$/);
    await expect(page.locator('a.nav-icon-btn[href="/offers"] .nav-icon-badge')).toHaveText('1');
  });
}

test('Offers: a lost signal keeps the rows, and its return brings list and counts up to date', async ({ page }) => {
  const s = state({ incoming: [offer(1), offer(2)] });
  await account(page, s);
  await page.goto('/offers');
  await expect(page.getByRole('button', { name: /Accept/ })).toHaveCount(2, { timeout: 20_000 });
  s.down = true;
  await show(page, 'visible');
  await page.waitForTimeout(500);
  await expect(page.getByRole('button', { name: /Accept/ })).toHaveCount(2);
  s.down = false; s.incoming = [offer(1)];
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByRole('button', { name: /Accept/ })).toHaveCount(1);
  await expect(strip(page, 'Offers')).toHaveText(/1$/);
  await expect(page.locator('a.nav-icon-btn[href="/offers"] .nav-icon-badge')).toHaveText('1');
});

test('Trades: waking without a signal keeps the rows on screen', async ({ page }) => {
  const s = state({ trades: [trade(1, 'VERIFIED')] });
  await account(page, s);
  await page.goto('/profile/trades');
  await expect(page.locator('.trade-row')).toHaveCount(1, { timeout: 20_000 });
  s.down = true;
  await show(page, 'visible');
  await page.waitForTimeout(800);
  await expect(page.locator('.trade-row')).toHaveCount(1);
});

test('Notifications: read in another tab, the page follows the bell', async ({ page }) => {
  const s = state({ notes: [note(1, false), note(2, false), note(3, true)] });
  await account(page, s);
  await page.goto('/notifications');
  await expect(page.locator('.notif-feed-row.unread')).toHaveCount(2, { timeout: 20_000 });
  s.notes = s.notes.map(n => ({ ...n, read: true }));
  await show(page, 'visible');
  await expect(page.locator('.notif-feed-row.unread')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('0 unread');
});

test('Offers: one tap on Cancel asks before the offer is gone', async ({ page }) => {
  const s = state({ outgoing: [offer(5, { buyerUserId: 3, sellerUserId: 9 })] });
  await account(page, s);
  let sent = 0;
  await page.route('**/api/offers/5', (r) => { sent += 1; return r.fulfill(json({ id: 5, status: 'CANCELLED' })); });
  await page.goto('/offers/outgoing');
  const cancel = page.getByRole('button', { name: 'Cancel offer on Cap 5' });
  await cancel.tap({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Keep offer' }).tap();
  expect(sent).toBe(0);
  await cancel.tap();
  await page.getByRole('button', { name: 'Cancel offer', exact: true }).tap();
  await expect.poll(() => sent).toBe(1);
});

test('Back from a row far down a long list returns to that row', async ({ page }) => {
  const s = state({ notes: Array.from({ length: 80 }, (_, i) => note(i + 1, true)) });
  await account(page, s);
  await page.goto('/notifications');
  await expect(page.locator('.notif-feed-row')).toHaveCount(80, { timeout: 20_000 });
  await page.evaluate(() => window.scrollTo({ top: 3000, behavior: 'instant' }));
  await page.waitForTimeout(300);
  const at = await page.evaluate(() => window.scrollY);
  const row = await page.evaluate(() => [...document.querySelectorAll('.notif-feed-row [role="button"]')].findIndex(e => e.getBoundingClientRect().top > 200));
  await page.locator('.notif-feed-row [role="button"]').nth(row).tap();
  await expect(page).toHaveURL(/\/wallet/);
  // The list is slower than the page around it.
  await page.route(/\/api\/notifications(\?|$)/, async (r) => { await new Promise(ok => setTimeout(ok, 700)); return r.fulfill(json({ items: s.notes, unread: 0 })); });
  await page.goBack();
  await expect(page.locator('.notif-feed-row')).toHaveCount(80);
  await page.waitForTimeout(500);
  expect(Math.abs(await page.evaluate(() => window.scrollY) - at)).toBeLessThan(5);
});
