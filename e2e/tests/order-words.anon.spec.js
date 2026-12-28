// @ts-check
const { test, expect } = require('@playwright/test');

// Buy orders, offers, disputes and big sums say what is true (2026-12-28).
// Every answer is stubbed: nothing is bought, sold or filed on the server.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ME = 3, NOW = Date.now(), DAY = 864e5;
const GOOD = 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=AbCdEf12';
const item = { id: 5, name: 'Order Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 10, isListed: true, supply: 1 };

async function signedIn(page, me = {}, currency = 'USD') {
  const user = { id: ME, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, steamId64: '1', tradeUrl: GOOD, ...me };
  await page.addInitScript((c) => { try { localStorage.setItem('sb_cookie_consent', 'all'); localStorage.setItem('sb_currency', c); } catch (_) {} }, currency);
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(user)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: 5, currency: 'USD' })));
  return user;
}
const order = (id, extra) => ({ id, itemId: 5, itemName: 'Order Hat ' + id, status: 'ACTIVE', maxPrice: 1.3, quantity: 2, originalQuantity: 2,
  spent: null, createdAt: NOW, updatedAt: NOW, ...extra });

// ── The list ──────────────────────────────────────────────────
test('an order says how many it bought and what was paid', async ({ page }) => {
  await signedIn(page);
  await page.route(/\/api\/buy-orders$/, (r) => r.fulfill(json([order(1), order(2, { quantity: 1, spent: 1.2 }),
    order(3, { status: 'FILLED', quantity: 0, spent: 2.45 }), order(4, { status: 'CANCELLED', quantity: 1, originalQuantity: 1 }),
    order(5, { status: 'FILLED', quantity: 0 })])));
  await page.goto('/buy-orders');
  await page.getByRole('button', { name: /^All · 5/ }).click({ timeout: 20_000 });
  const row = (n) => page.locator('.buyorder-row').filter({ hasText: 'Order Hat ' + n });
  await expect(row(1)).toContainText('Bought 0 of 2');
  await expect(row(2)).toContainText('Bought 1 of 2');
  await expect(row(2)).toContainText('Paid $1.20');
  await expect(row(3)).toContainText('Bought 2 of 2');
  await expect(row(3)).toContainText('Paid $2.45');
  await expect(row(4)).toContainText('Bought 0 of 1');
  // What was paid is not known: nothing is claimed.
  await expect(row(5)).toContainText('Bought 2 of 2');
  await expect(row(5)).not.toContainText('Paid');
});

test('Edit opens with the cents, and its buttons stay side by side at 360', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await signedIn(page);
  await page.route(/\/api\/buy-orders$/, (r) => r.fulfill(json([order(1, { maxPrice: 1.2 })])));
  await page.goto('/buy-orders');
  await page.getByRole('button', { name: /^Edit buy order/ }).click({ timeout: 20_000 });
  await expect(page.getByLabel('New max price per item in USD')).toHaveValue('1.20');
  const [save, cancel] = await Promise.all(['Save', 'Cancel edit'].map((name) => page.getByRole('button', { name, exact: true }).boundingBox()));
  expect(Math.abs((save?.y ?? 0) - (cancel?.y ?? 99))).toBeLessThan(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

// ── The form ──────────────────────────────────────────────────
async function form(page, me = {}) {
  const user = await signedIn(page, me);
  /** @type {any[]} */
  const calls = [];
  await page.route(/\/api\/database/, (r) => r.fulfill(json({ items: [item], total: 1 })));
  await page.route(/\/api\/listings\/item\/5/, (r) => r.fulfill(json([{ id: 60, status: 'ACTIVE', listingType: 'BUY_NOW', price: 10, sellerUserId: 8, item }])));
  await page.route(/\/api\/buy-orders\/.*(projected|position)/, (r) => r.fulfill(json({ position: 1 })));
  await page.route(/\/api\/buy-orders$/, (r) => {
    if (r.request().method() === 'GET') return r.fulfill(json([]));
    calls.push(['order', r.request().postDataJSON().maxPrice]);
    return r.fulfill(json({ id: 9, status: 'ACTIVE', quantity: 1 }));
  });
  await page.route('**/api/profile/trade-url', (r) => {
    const { tradeUrl } = r.request().postDataJSON();
    calls.push(['url', tradeUrl]);
    if (tradeUrl !== GOOD) return r.fulfill(json({ code: 'INVALID', message: 'That trade URL belongs to a different Steam account.' }, 400));
    user.tradeUrl = tradeUrl;
    return r.fulfill(json({ tradeUrl }));
  });
  await page.goto('/buy-orders');
  return calls;
}

test('a max over a copy on sale is told while typing, with the way to it', async ({ page }) => {
  const calls = await form(page);
  await page.getByRole('button', { name: '+ Create Buy Order' }).click({ timeout: 20_000 });
  await page.getByRole('button', { name: /^Pick Order Hat/ }).click();
  const max = page.getByLabel('Maximum price per item');
  await max.fill('12');
  const over = page.getByTestId('buyorder-over');
  await expect(over).toContainText('A copy is on sale for $10.00');
  await expect(page.getByText(/in queue/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Place Buy Order' }).click();
  await expect(over).toBeVisible();
  expect(calls).toEqual([]);
  // The red box keeps its words off its edges.
  const short = page.locator('.acct-note.bad', { hasText: 'Wallet short' });
  expect(await short.evaluate((n) => parseFloat(getComputedStyle(n).paddingLeft))).toBeGreaterThanOrEqual(10);
  await max.fill('9');
  await expect(over).toHaveCount(0);
  await max.fill('12');
  await over.getByRole('link').click();
  await expect(page).toHaveURL(/\/item\/5$/);
});

test('the trade URL an order needs is set on the Buy Orders page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const calls = await form(page, { tradeUrl: '' });
  const url = page.getByLabel('A buy order needs your Steam trade URL');
  const save = page.getByRole('button', { name: 'Save trade URL' });
  await save.click({ timeout: 20_000 });
  await expect(page.getByText('Paste your Steam trade URL first.')).toBeVisible();
  await expect(url).toBeFocused();
  expect(calls).toEqual([]);
  await url.fill('https://steamcommunity.com/tradeoffer/new/?partner=2&token=AbCdEf12');
  await save.click();
  await expect(page.getByText('That trade URL belongs to a different Steam account.')).toBeInViewport();
  await url.fill(GOOD);
  await save.click();
  await expect(url).toHaveCount(0);
  await expect(page.getByRole('button', { name: '+ Create Buy Order' })).toBeVisible();
  await expect(page).toHaveURL(/\/buy-orders$/);
});

// ── A match that sold ─────────────────────────────────────────
for (const [status, says] of [['SOLD', 'Sold to a buy order for $1.20. You receive $1.18 once the trade is complete.'],
  ['ACTIVE', 'Listing dropped to $1.20. No buy order has bought it yet, so it stays on sale at that price.']]) {
  test(`matching a buy order tells what happened (${status})`, async ({ page }) => {
    await signedIn(page);
    const l = { id: 60, status: 'ACTIVE', listingType: 'BUY_NOW', price: 1.9, sellerUserId: ME, listedAt: NOW, item };
    await page.route(/\/api\/listings\/my-stall(\?.*)?$/, (r) => r.fulfill(json([l])));
    await page.route(/\/api\/buy-orders\/(?!$)/, (r) => r.fulfill(json({ 5: { count: 1, bestBid: 1.2 } })));
    await page.route('**/api/listings/60/stall', (r) => r.fulfill(json({ id: 60, price: 1.2 })));
    await page.route('**/api/listings/60', (r) => r.fulfill(json({ ...l, price: 1.2, status })));
    await page.goto('/me/stall');
    await page.getByRole('button', { name: 'Match $1.20' }).click({ timeout: 20_000 });
    const ask = page.locator('dialog.ask');
    await expect(ask).toContainText('your item sells to it at once');
    await ask.getByRole('button', { name: 'Drop to $1.20' }).click();
    await expect(page.locator('.sale-toast').filter({ hasText: says })).toBeVisible();
  });
}

// ── A raised offer ────────────────────────────────────────────
const offer = (id, extra) => ({ id, listingId: 61, itemId: 5, itemName: 'Hat', buyerUserId: ME, sellerUserId: 8, buyerName: 'carol', sellerName: 'eve',
  amount: 7, askingPrice: 20, author: 'USER', status: 'CANCELLED', createdAt: NOW - id * 1000, updatedAt: NOW, ...extra });
const raised = [offer(1, { status: 'PENDING', amount: 13.25, parentOfferId: 2, expiresAt: NOW + DAY }), offer(2, { amount: 12 }), offer(3)];
for (const side of ['outgoing', 'incoming']) {
  for (const path of [`/offers/${side}`, `/profile/offers?view=${side}`]) {
    test(`an offer that was raised says so (${path})`, async ({ page }) => {
      await signedIn(page);
      for (const s of ['outgoing', 'incoming']) await page.route('**/api/offers/' + s, (r) => r.fulfill(json(s === side ? raised : [])));
      await page.goto(path);
      await expect(page.locator('.offer-row').nth(1).locator('.wallet-tx-status')).toHaveText('Raised to $13.25', { timeout: 20_000 });
      await expect(page.locator('.offer-row').nth(2).locator('.wallet-tx-status')).toHaveText('Cancelled');
    });
  }
}

// ── A dispute ─────────────────────────────────────────────────
test('a dispute is not filed before a reason is chosen', async ({ page }) => {
  await signedIn(page);
  /** @type {string[]} */
  const sent = [];
  await page.route(/\/api\/trades(\?.*)?$/, (r) => r.fulfill(json([{ id: 41, itemId: 5, itemName: 'Hat', price: 4, feeAmount: 0.08, createdAt: NOW, updatedAt: NOW,
    unreadCount: 0, counterpartyName: 'dave', state: 'PENDING_BUYER_CONFIRM', sentAt: NOW, expiresAt: NOW + DAY, buyerUserId: ME, sellerUserId: 9 }])));
  await page.route('**/api/trades/41/dispute', (r) => { sent.push(r.request().postDataJSON().reason); return r.fulfill(json({ id: 41, state: 'DISPUTED' })); });
  await page.goto('/profile/trades');
  await page.locator('#trade-41').getByRole('button', { name: 'Dispute' }).click({ timeout: 20_000 });
  const box = page.getByRole('dialog', { name: 'Dispute this trade' });
  const reason = box.getByLabel('Dispute reason');
  await expect(reason.locator('option:checked')).toHaveText('Choose a reason');
  await box.getByRole('button', { name: 'File dispute' }).click();
  await expect(box.getByRole('alert')).toHaveText('Choose a reason first.');
  await expect(reason).toBeFocused();
  expect(sent).toEqual([]);
  await reason.selectOption('Item not received');
  await box.getByRole('button', { name: 'File dispute' }).click();
  await expect.poll(() => sent).toEqual(['Item not received']);
});

// ── Big sums ──────────────────────────────────────────────────
for (const width of [768, 1024, 1140, 1440]) {
  test(`five-figure CAD sums stay whole on Transactions (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await signedIn(page, {}, 'CAD');
    await page.route('**/api/profile/me', (r) => r.fulfill(json({ user: { id: ME, displayName: 'carol' }, stats: {} })));
    await page.route('**/api/wallet/transactions', (r) => r.fulfill(json([['DEPOSIT', 48211.55], ['PURCHASE', 38765.4], ['ADJUSTMENT_CREDIT', 12999.99]]
      .map(([type, amount], i) => ({ id: 104512 + i, type, amount, status: 'COMPLETED', description: 'Row ' + i, createdAt: NOW - i * 1000 })))));
    await page.goto('/profile/transactions');
    const table = page.locator('.is-money');
    await expect(table).toContainText('CA$', { timeout: 20_000 });
    await expect(table).toContainText(/adjustment credit/i);
    const bad = await page.evaluate(() => [...document.querySelectorAll('.tx-figures .admin-stat-val, .is-money td.right')].filter((n) => {
      const r = document.createRange();
      r.selectNodeContents(n);
      const words = r.getBoundingClientRect(), cell = (n.closest('.admin-stat') || n).getBoundingClientRect();
      return words.height > 34 || words.right > cell.right + 1 || words.left < cell.left - 1;
    }).map((n) => n.textContent));
    expect(bad).toEqual([]);
  });
}
