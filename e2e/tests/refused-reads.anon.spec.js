// @ts-check
const { test, expect } = require('@playwright/test');

// On a busy day one side request can be refused (429) or fail (500). The page
// must not then say, or silently imply, that there is nothing there.
const json = (body, status = 200, headers = {}) => ({ status, headers, contentType: 'application/json', body: JSON.stringify(body) });
const REFUSED = (after) => json({ code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' }, 429, { 'Retry-After': String(after) });
const BROKEN = json({ error: 'boom' }, 500);

// Answers GETs matching `re` with answer(n) (n = 1 for the first), or lets them
// through when it returns null. Returns the running count.
async function side(page, re, answer) {
  const calls = { n: 0 };
  await page.route((u) => re.test(u.pathname), (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const a = answer(++calls.n);
    return a ? r.fulfill(a) : r.fallback();
  });
  return calls;
}
const signIn = (page, id, next) => page.goto(`/api/auth/steam/dev-login?userId=${id}&next=${encodeURIComponent(next)}`);

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
});

test('a refused Similar offers read is asked again when the server says, and the section shows', async ({ page }) => {
  const calls = await side(page, /^\/api\/items\/7\/similar$/, (n) => (n === 1 ? REFUSED(1) : null));
  await page.goto('/item/7');
  await expect(page.getByTestId('similar-offers').locator('a.similar-card').first()).toBeVisible({ timeout: 15_000 });
  expect(calls.n).toBe(2);
});

test('a read is asked again once only, and not at all for a long wait or a write', async ({ page }) => {
  await page.goto('/item/7');
  await expect(page.locator('h1.modal-name')).toBeVisible();
  const short = await side(page, /^\/api\/t-short$/, () => REFUSED(1));
  const long = await side(page, /^\/api\/t-long$/, () => REFUSED(30));
  let writes = 0;
  await page.route('**/api/t-write', (r) => { writes++; return r.fulfill(REFUSED(1)); });
  const codes = await page.evaluate(async () => {
    const a = await fetch('/api/t-short'); const b = await fetch('/api/t-long');
    const c = await fetch('/api/t-write', { method: 'POST' });
    await new Promise((ok) => setTimeout(ok, 2000));
    return [a.status, b.status, c.status];
  });
  expect(codes).toEqual([429, 429, 429]);
  expect([short.n, long.n, writes]).toEqual([2, 1, 1]);
});

test('Similar offers that failed to load say so, and Retry brings them back', async ({ page }) => {
  await side(page, /^\/api\/items\/7\/similar$/, (n) => (n === 1 ? BROKEN : null));
  await page.goto('/item/7');
  const note = page.getByTestId('similar-failed');
  await expect(note).toContainText("Couldn't load similar items.");
  await note.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByTestId('similar-offers').locator('a.similar-card').first()).toBeVisible();
  await expect(note).toHaveCount(0);
});

test('a stall whose sales failed to load says so, and Retry brings them back', async ({ page }) => {
  await side(page, /^\/api\/listings\/stall\/3\/recent-sales$/, (n) => (n === 1 ? BROKEN : json([
    { listingId: 9001, itemId: 7, itemName: 'Lunar Jacket 2026', price: 5, soldAt: Date.now() - 60_000, listingType: 'BUY_NOW' }
  ])));
  await page.goto('/stall/3');
  const note = page.getByTestId('stall-sales-failed');
  await expect(note).toBeVisible({ timeout: 15_000 });
  await note.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText('Recent sales (1)')).toBeVisible();
  await expect(note).toHaveCount(0);
});

test('past bids that failed to load are not "No past bids yet"', async ({ page }) => {
  await side(page, /^\/api\/bids\/my-past$/, (n) => (n === 1 ? BROKEN : null));
  await signIn(page, 4, '/profile/autobids');
  await page.getByRole('tab', { name: /^Past/ }).click();
  const note = page.getByTestId('past-bids-failed');
  await expect(note).toBeVisible();
  await expect(page.getByText('No past bids yet')).toHaveCount(0);
  await note.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText('No past bids yet')).toBeVisible();
});

test('my stall says when it could not check for items waiting to be sent', async ({ page }) => {
  await side(page, /^\/api\/listings\/my-stall\/pending-escrow$/, (n) => (n === 1 ? BROKEN : null));
  await signIn(page, 4, '/me/stall');
  const note = page.getByTestId('stall-held-failed');
  await expect(note).toBeVisible({ timeout: 15_000 });
  await note.getByRole('button', { name: 'Retry' }).click();
  await expect(note).toHaveCount(0);
});

test('the leader of an auction keeps "You\'re the top bidder" when a bid re-read fails', async ({ page }) => {
  await signIn(page, 4, '/');
  const mine = (await (await page.request.get('/api/bids/my-active')).json()).find((b) => b.status === 'WINNING');
  expect(mine, 'the seed should have user 4 leading an auction').toBeTruthy();
  const l = await (await page.request.get(`/api/listings/${mine.listingId}`)).json();
  let push;
  const pushed = new Promise((ok) => { push = ok; });
  await page.route(`**/api/bids/stream/${l.id}`, async (r) => {
    await pushed;
    const tick = { listingId: l.id, currentBid: l.currentBid, bidCount: l.bidCount, expiresAt: l.expiresAt, status: 'ACTIVE' };
    await r.fulfill({ status: 200, contentType: 'text/event-stream', body: `retry: 60000\nevent: bid\ndata: ${JSON.stringify(tick)}\n\n` }).catch(() => {});
  });
  let broken = false;
  const calls = await side(page, new RegExp(`^/api/bids/listing/${l.id}$`), () => (broken ? BROKEN : null));
  await page.goto(`/item/${l.item.id}?listing=${l.id}`);
  const banner = page.locator('.auction-status-banner.winning');
  if (!(await banner.waitFor({ timeout: 4000 }).then(() => true, () => false))) {
    await page.locator(`[data-listing-id="${l.id}"]`).getByRole('button', { name: /bid/i }).first().click();
  }
  await expect(banner).toBeVisible();
  const before = calls.n;
  broken = true; push();
  await expect.poll(() => calls.n).toBeGreaterThan(before);
  await page.waitForTimeout(500);
  await expect(banner).toBeVisible();
});

test('the offers count in the header survives a failed re-read', async ({ page }) => {
  let broken = false;
  const calls = await side(page, /^\/api\/offers\/counts$/, () => (broken ? BROKEN : json({ incomingPending: 3, outgoingPending: 0, countersAwaiting: 0 })));
  await signIn(page, 4, '/market');
  const link = page.locator('a.nav-icon-btn[href="/offers"]');
  await expect(link).toHaveAttribute('aria-label', 'Offers (3 pending)');
  const before = calls.n;
  broken = true;
  await page.evaluate(() => window.dispatchEvent(new Event('sb:offers-changed')));
  await expect.poll(() => calls.n).toBeGreaterThan(before);
  await page.waitForTimeout(500);
  await expect(link).toHaveAttribute('aria-label', 'Offers (3 pending)');
});

test('a wallet that failed to load says so instead of spinning, and a loaded one survives a failed refresh', async ({ page }) => {
  let broken = true;
  const calls = await side(page, /^\/api\/wallet$/, () => (broken ? BROKEN : json({ balance: 50, currency: 'USD' })));
  await signIn(page, 4, '/wallet');
  await expect(page.getByRole('heading', { name: "Couldn't load your wallet" })).toBeVisible();
  broken = false;
  await page.getByRole('button', { name: 'Retry' }).click();
  const balance = page.locator('.wallet-hero-balance');
  await expect(balance).toContainText('50.00');
  const before = calls.n;
  broken = true;
  await page.evaluate(() => window.dispatchEvent(new Event('sb:wallet-changed')));
  await expect.poll(() => calls.n).toBeGreaterThan(before);
  await page.waitForTimeout(500);
  await expect(balance).toContainText('50.00');
});

test('checkout does not call an unread balance $0.00', async ({ page }) => {
  let broken = true;
  await side(page, /^\/api\/wallet$/, () => (broken ? BROKEN : json({ balance: 500, currency: 'USD' })));
  await page.route('**/api/auth/steam/me', async (r) => {
    const res = await r.fetch();
    return r.fulfill({ response: res, json: { ...(await res.json()), tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdefgh' } });
  });
  await signIn(page, 4, '/market');
  const rows = await (await page.request.get('/api/listings?sort=price_asc')).json();
  const l = (rows.items || rows).find((x) => x.listingType !== 'AUCTION' && x.sellerUserId !== 4);
  await page.route('**/api/cart', (r) => (r.request().method() === 'GET' ? r.fulfill(json([l.id])) : r.fallback()));
  await page.evaluate((x) => localStorage.setItem('sb_cart', JSON.stringify([
    { id: x.id, itemId: x.item.id, name: x.item.name, price: x.price, sellerName: x.sellerName, sellerUserId: x.sellerUserId }
  ])), l);
  await page.goto('/cart');
  await page.getByRole('button', { name: /^Checkout/ }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Confirm purchase' });
  await expect(dialog.getByTestId('cart-balance-failed')).toBeVisible();
  await expect(dialog.getByText('Not enough balance.')).toHaveCount(0);
  // Rows are bought one by one, so a cart never goes out on an unread balance.
  await expect(dialog.getByRole('button', { name: /^Confirm/ })).toBeDisabled();
  broken = false;
  await dialog.getByRole('button', { name: 'Retry' }).click();
  await expect(dialog.getByText('Balance after:')).toBeVisible();
  await expect(dialog.getByRole('button', { name: /^Confirm/ })).toBeEnabled();
});
