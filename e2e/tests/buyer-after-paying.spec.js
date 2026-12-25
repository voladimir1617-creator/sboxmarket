// @ts-check
const { test, expect } = require('@playwright/test');

// What a buyer is told after paying (2026-12-25): the deadline's effect on the
// money was only in a hover title, so a phone never showed it.
const DAY = 86_400_000;
const row = (over) => ({
  id: 9001, listingId: 1, itemId: 1, itemName: 'Stub Hat', buyerUserId: 1, sellerUserId: 999,
  price: 1.5, feeAmount: 0.03, note: null, createdAt: Date.now() - DAY, updatedAt: Date.now() - DAY,
  settledAt: null, sentAt: null, tradeOfferUrl: null, expiresAt: Date.now() + 2 * DAY,
  unreadCount: 0, lastMessage: null, counterpartyTradeUrl: null, counterpartyName: 'StubSeller', ...over,
});
const stub = (page, t, protection = null) => Promise.all([
  page.route(/\/api\/trades(\?.*)?$/, (r) => r.fulfill({ json: [t], headers: { 'X-Total-Count': '1' } })),
  page.route(/\/api\/trades\/9001\/protection$/, (r) => r.fulfill({ json: { tradeId: 9001, protected: !!protection, protection } })),
]);

test.use({ viewport: { width: 390, height: 844 } });

for (const [state, over, text] of [
  ['PENDING_SELLER_ACCEPT', {}, /Your \$1\.50 is held in escrow\. If the item is not sent by .+, the trade cancels and the money goes back to your wallet\./],
  ['PENDING_SELLER_SEND', { expiresAt: Date.now() - 1000 }, /still held in escrow\. It goes back to your wallet when the trade is cancelled/],
  ['PENDING_BUYER_CONFIRM', { sentAt: Date.now() - DAY }, /press Confirm receipt\. If you do nothing, the money goes to the seller automatically on /],
  ['DISPUTED', { expiresAt: null }, /Your \$1\.50 stays held in escrow until support refunds you or releases it/],
]) {
  test(`a ${state} purchase says where the money is (${text.source.slice(0, 20)})`, async ({ page }) => {
    await stub(page, row({ state, ...over }));
    await page.goto('/profile/trades');
    await expect(page.locator('.trade-row')).toContainText(text, { timeout: 15_000 });
  });
}

test('a paid-out dispute says the money is in the wallet and spending is paused', async ({ page }) => {
  await stub(page, row({ state: 'DISPUTED', expiresAt: null }), { status: 'CLAIMED', coverageAmount: 1.5, feeAmount: 0.25 });
  await page.goto('/profile/trades');
  const r = page.locator('.trade-row');
  await expect(r).toContainText('$1.50 is back in your wallet', { timeout: 15_000 });
  await expect(r).toContainText('purchases and withdrawals are paused');
});

test('focus stays on the item page after buying from the keyboard', async ({ page }) => {
  const all = await (await page.request.get('/api/listings?sort=price_asc')).json();
  const l = all.find((x) => x.status === 'ACTIVE' && x.listingType !== 'AUCTION' && x.sellerUserId == null && Number(x.price) < 5);
  test.skip(!l, 'no cheap in-platform listing left in this database');
  await page.goto(`/item/${l.item.id}`);
  await page.getByRole('button', { name: /Buy now/i }).first().press('Enter');
  await page.getByRole('button', { name: /Confirm purchase/ }).press('Enter');
  await expect(page.getByText(/^Bought "/).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('h1.modal-name')).toBeFocused();
});

test('confirming receipt from the keyboard leaves focus on the trade', async ({ page }) => {
  let state = 'PENDING_BUYER_CONFIRM';
  await page.route(/\/api\/trades(\?.*)?$/, (r) => r.fulfill({ json: [row({ state })], headers: { 'X-Total-Count': '1' } }));
  await page.route(/\/api\/trades\/9001\/confirm$/, (r) => { state = 'VERIFIED'; return r.fulfill({ json: { id: 9001, state } }); });
  await page.goto('/profile/trades');
  await page.getByRole('button', { name: /Confirm receipt/ }).press('Enter');
  await page.getByRole('button', { name: 'Release funds' }).press('Enter');
  await expect(page.locator('#trade-9001 .trade-state')).toBeFocused();
  await expect(page.locator('#trade-9001 .trade-state')).toContainText('Verified');
});
