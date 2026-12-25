// @ts-check
const { test, expect } = require('@playwright/test');

// Both sides of one trade read the same money and dates, and a page left open
// while the other side acts catches up when its old button is refused.
const json = (body, status = 200, headers = {}) => ({ status, headers, contentType: 'application/json', body: JSON.stringify(body) });

async function tradeOf(page, extra) {
  await page.goto('/');
  const me = await (await page.request.get('/api/auth/steam/me')).json();
  const now = Date.now();
  const row = {
    id: 9101, listingId: 1, itemId: 1, itemName: 'Stub Hat', buyerUserId: 999, sellerUserId: me.id,
    price: 50, feeAmount: 1, state: 'PENDING_SELLER_ACCEPT', note: null, createdAt: now, updatedAt: now,
    settledAt: null, sentAt: null, expiresAt: now + 2 * 86_400_000, unreadCount: 0, lastMessage: null,
    counterpartyTradeUrl: null, counterpartyName: 'StubBuyer', ...extra,
  };
  await page.route(/\/api\/trades(\?.*)?$/, (r) => r.fulfill(json([row], 200, { 'X-Total-Count': '1' })));
  await page.route(/\/api\/trades\/9101\/protection$/, (r) => r.fulfill(json({ protected: false })));
  return row;
}

test('the seller reads what they are paid after the fee, and what the trade waits for', async ({ page }) => {
  await tradeOf(page, { state: 'PENDING_BUYER_CONFIRM', sentAt: Date.now() });
  await page.goto('/profile/trades');
  await expect(page.locator('#trade-9101')).toContainText(
    'Waiting for the buyer. You get $49.00 (after the $1.00 fee) when they confirm, or automatically on', { timeout: 15_000 });
});

test('Accept on a trade the buyer has cancelled says so and drops the old button', async ({ page }) => {
  const row = await tradeOf(page, {});
  const says = 'This trade was already cancelled and the buyer refunded.';
  await page.route(/\/api\/trades\/9101\/accept$/, (r) => r.fulfill(json({ code: 'INVALID_STATE', message: says }, 400)));
  await page.goto('/profile/trades');
  const accept = page.getByRole('button', { name: /^Accept trade for Stub Hat/ });
  await expect(accept).toBeVisible({ timeout: 15_000 });
  Object.assign(row, { state: 'CANCELLED', cancelledBy: 'BUYER', expiresAt: null });
  await accept.click();
  await expect(page.getByText(says).first()).toBeVisible();
  // Well inside the page's own 10-second re-read.
  await expect(accept).toHaveCount(0, { timeout: 3_000 });
  await expect(page.locator('#trade-9101')).toContainText('Cancelled by the buyer');
});

test('a protection fee is not shown as a purchase', async ({ page }) => {
  await page.route('**/api/wallet/transactions', (r) => r.fulfill(json([
    { id: 2, type: 'PURCHASE', status: 'COMPLETED', amount: 0.4, stripeReference: 'trade_protection', description: 'Trade Protection on Stub Hat', listingId: 1, createdAt: Date.now() },
    { id: 1, type: 'PURCHASE', status: 'COMPLETED', amount: 20, stripeReference: 'wallet', description: 'Bought Stub Hat', listingId: 1, createdAt: Date.now() },
  ])));
  await page.goto('/wallet/history');
  const rows = page.locator('.wallet-tx-list .wallet-tx');
  await expect(rows).toHaveCount(2, { timeout: 15_000 });
  await expect(rows.first().locator('.wallet-tx-type')).toContainText('Protection fee');
  await page.getByRole('button', { name: 'Purchases', exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Bought Stub Hat');
});
