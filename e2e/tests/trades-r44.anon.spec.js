// @ts-check
const { test, expect } = require('@playwright/test');

// Trades on a phone: what waits for you first, one step and its button per row,
// the rest one press away. Offers, bids and the header: numbers that agree.
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const HOUR = 3600_000;
const now = Date.now();
const trade = (id, state, over = {}) => ({ id, state, itemName: `Hat ${id}`, itemId: 11, price: 5, feeAmount: 0.1, buyerUserId: 3, sellerUserId: 9, counterpartyName: 'dave',
  counterpartyTradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=2&token=x', createdAt: now - id * HOUR, updatedAt: now - id * HOUR, expiresAt: now + 48 * HOUR, ...over });
const selling = { buyerUserId: 9, sellerUserId: 3 };
const offer = (id, over = {}) => ({ id, listingId: id, itemId: 11, itemName: `Cap ${id}`, amount: 4, askingPrice: 5, status: 'PENDING', author: 'BUYER',
  buyerUserId: 9, sellerUserId: 3, buyerName: 'dave', sellerName: 'dave', createdAt: now - HOUR, updatedAt: now - HOUR, expiresAt: now + 48 * HOUR, ...over });

async function account(page, s = {}) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  for (const [url, body] of Object.entries({
    'auth/steam/me': ME, 'profile/me': { user: ME, accountStanding: { level: 'GOOD' } }, trades: s.trades || [],
    'offers/incoming*': s.incoming || [], 'offers/outgoing*': s.outgoing || [], 'support/tickets': [],
    'offers/counts': { incomingPending: 2, outgoingPending: 2, countersAwaiting: 1 },
    'profile/pending-actions': { total: 12, sellerTrades: 1, buyerTrades: 1, incomingOffers: 2, offerCounters: 1, unreadChat: 4, pendingReviews: 3 },
    'bids/my-active': s.bids || [], wallet: s.wallet || {}, 'wallet/transactions*': []
  })) await page.route('**/api/' + url, (r) => r.fulfill(json(body)));
}
const TRADES = [
  trade(1, 'VERIFIED'), trade(2, 'PENDING_SELLER_ACCEPT'),
  trade(3, 'PENDING_BUYER_CONFIRM', { sentAt: now - HOUR, expiresAt: now + 60 * HOUR }),
  trade(4, 'PENDING_SELLER_SEND', { ...selling, expiresAt: now + 20 * HOUR }), trade(5, 'CANCELLED', { cancelledBy: 'SELLER' })
];

test.describe('a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('Trades opens on what waits for you, one step per row, the rest under Details', async ({ page }) => {
    await account(page, { trades: TRADES });
    await page.goto('/profile/trades');
    const rows = page.locator('.trade-row');
    await expect(rows).toHaveCount(5, { timeout: 20_000 });
    // The nearest deadline of yours on top, then the rest as before.
    await expect.poll(() => rows.evaluateAll((r) => r.map((x) => x.id))).toEqual(['trade-4', 'trade-3', 'trade-1', 'trade-2', 'trade-5']);
    expect((await rows.first().boundingBox())?.y).toBeLessThan(330);
    const send = page.locator('#trade-4');
    await expect(send.locator('.trade-next')).toHaveText(/^Send the item in Steam by .+, then press Mark sent\.$/);
    await expect(send.getByRole('button', { name: /^Mark sent/ })).toBeVisible();
    await expect(send.getByRole('link', { name: '@dave' })).toBeVisible(); // where to send it
    const confirm = page.locator('#trade-3');
    await expect(confirm.locator('.trade-next')).toHaveText(/^Accept the offer in Steam, then confirm once you have the item\. The seller is paid automatically on .+\.$/);
    // Money goes out by itself here, so the way to stop it is not folded away.
    for (const name of [/^Confirm receipt/, 'Dispute']) await expect(confirm.getByRole('button', { name })).toBeVisible();
    // Everything else is there, one press away, and goes back.
    const hidden = send.getByText(/You get \$4\.90/);
    const more = send.getByRole('button', { name: /^Details of Hat 4/ });
    for (const x of [hidden, send.getByRole('button', { name: 'Cancel' }), send.locator('.trade-progress-stepper'), send.getByRole('button', { name: 'Copy trade #4' })]) await expect(x).toBeHidden();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    for (const x of [hidden, send.getByRole('button', { name: /^Report/ }), send.getByRole('button', { name: /^Chat/ }), send.getByRole('button', { name: 'Cancel' }), send.locator('.trade-progress-stepper'), send.getByRole('button', { name: 'Copy trade #4' })]) await expect(x).toBeVisible();
    await more.click();
    await expect(hidden).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });

  test('Trades: role, search and the figures are behind Filter, dates and CSV behind More, which says when one is on', async ({ page }) => {
    await account(page, { trades: TRADES });
    await page.goto('/profile/trades');
    const filter = page.getByRole('button', { name: /^Filter/ });
    await expect(filter).toBeVisible({ timeout: 20_000 });
    const tools = [page.getByRole('group', { name: 'Role' }), page.getByLabel('Search trades'),
      page.getByRole('button', { name: 'Hide active' }), page.locator('.trade-summary-chips')];
    const csv = page.getByRole('link', { name: /CSV/ });
    const from = page.getByLabel('Date range start');
    for (const x of [csv, from]) await expect(x).toBeHidden();
    for (const x of tools) await expect(x).toBeHidden();
    await filter.click();
    for (const x of tools) await expect(x).toBeVisible();
    await page.locator('summary', { hasText: /^More$/ }).click();
    for (const x of [csv, from]) await expect(x).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Selling' }).click();
    await expect(page.locator('.trade-row')).toHaveCount(1);
    await filter.click();
    await expect(tools[0]).toBeHidden();
    await expect(filter).toHaveText(/1$/);
  });

  test('a message that waits keeps the chat in sight', async ({ page }) => {
    await account(page, { trades: [trade(2, 'PENDING_SELLER_ACCEPT', { unreadCount: 2, lastMessage: { senderUserId: 9, body: 'Sending it tonight', createdAt: now } })] });
    await page.goto('/profile/trades');
    await expect(page.getByRole('button', { name: /^Chat about Hat 2/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('Sending it tonight')).toBeVisible();
  });
});

test('Offers: what to answer adds up to the tab and, with trades, to the avatar', async ({ page }) => {
  await account(page, {
    incoming: [offer(1), offer(2), offer(3, { author: 'SELLER' }), offer(4, { status: 'REJECTED', updatedAt: now })],
    outgoing: [offer(5, { buyerUserId: 3, sellerUserId: 9 }), offer(6, { buyerUserId: 3, sellerUserId: 9, author: 'SELLER' })]
  });
  for (const path of ['/offers', '/profile/offers']) {
    await page.goto(path);
    await expect(page.getByRole('tab', { name: /^Incoming/ })).toHaveText('Incoming2 to answer', { timeout: 20_000 });
    await expect(page.getByRole('tab', { name: /^Outgoing/ })).toHaveText('Outgoing1 to answer');
    await expect(page.locator('.profile-tab-badge').first()).toBeVisible();
    await expect(page.locator('.pending-actions-badge')).toHaveText('5'); // 2 trades and 3 offers
    await expect(page.locator('.user-chip')).toHaveAttribute('aria-label', /5 trades and offers wait for you/);
    // How an offer ended is beside its name; the prices end every row at one edge.
    const ended = page.locator('.offer-row').filter({ hasText: 'Cap 4' });
    const [name, said] = [await ended.getByText('Cap 4').boundingBox(), await ended.locator('.wallet-tx-status').boundingBox()];
    expect(Math.abs((name?.y || 0) + (name?.height || 0) / 2 - (said?.y || 0) - (said?.height || 0) / 2)).toBeLessThan(6);
    const edges = await page.locator('.offer-amt').evaluateAll((a) => a.map((x) => Math.round(x.getBoundingClientRect().right)));
    expect(new Set(edges).size).toBe(1);
    expect((await page.locator('.offer-prices').first().boundingBox())?.height).toBeLessThan(56); // two lines
  }
});

test('Active Bids: a maximum shows only where one is set, and the bid number stands last', async ({ page }) => {
  const bid = (id, over = {}) => ({ id, itemId: 11, listingId: id, itemName: `Coat ${id}`, amount: 10, maxAmount: 10, listingCurrentBid: 10, status: 'WINNING', kind: 'MANUAL', createdAt: now, listingExpiresAt: now + 5 * HOUR, ...over });
  await account(page, { bids: [bid(71), bid(72, { kind: 'AUTO', maxAmount: 25 })] });
  await page.goto('/profile/autobids');
  const row = (n) => page.locator('.db-row').filter({ hasText: `Coat ${n}` });
  await expect(row(71)).toContainText('—', { timeout: 20_000 });
  await expect(row(72)).toContainText('$25.00');
  await expect(row(71).locator('.db-rank')).toHaveCount(0);
  await expect(row(71).getByText('· #71')).toBeVisible();
  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(row(71).getByRole('link')).toHaveAttribute('title', /bid #71/);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(row(71).getByText('· #71')).toBeVisible();
  await expect(row(71).getByText('—')).toBeHidden();
  await expect(page.getByLabel('Date range start')).toBeHidden();
  await page.getByRole('button', { name: /^Filter/ }).click();
  await expect(page.getByLabel('Date range start')).toBeVisible();
});

test('Wallet has the title every account page has, and Withdraw says once what backs a bid', async ({ page }) => {
  await account(page, { wallet: { balance: 100, withdrawableNow: 100, bidsAmount: 40, pendingWithdrawAmt: 0, username: 'carol' } });
  await page.goto('/wallet/withdraw');
  const title = page.getByRole('heading', { level: 1 });
  await expect(title).toHaveText('Wallet · Withdraw', { timeout: 20_000 });
  expect((await title.boundingBox())?.height).toBeGreaterThan(24);
  await expect(page.getByTestId('withdraw-includes-bids')).toContainText('$40.00');
  await expect(page.getByTestId('wallet-on-bids')).toHaveCount(0);
  await page.goto('/wallet/deposit');
  await expect(page.getByTestId('wallet-on-bids')).toContainText('$40.00', { timeout: 20_000 });
});
