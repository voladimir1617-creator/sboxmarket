// @ts-check
const { test, expect } = require('@playwright/test');

// A refused counter keeps what was typed, Sell opens on what can be sold,
// and a cancelled sale says where to list the item again.

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Pass Tester', signedIn: true, sessionEpoch: 0 };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function signedIn(page) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}

test.describe('refusals and next steps', () => {
  for (const [code, open] of [['COUNTER_NOT_HIGHER', 1], ['OFFER_NOT_PENDING', 0]]) {
    test(`a counter refused with ${code} ${open ? 'keeps' : 'closes'} the form`, async ({ page }) => {
      await signedIn(page);
      await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([{
        id: 5, listingId: 9, itemName: 'Offer Hat', amount: 4, askingPrice: 20, status: 'PENDING', author: 'BUYER',
        buyerName: 'Buyer', createdAt: Date.now(), expiresAt: Date.now() + 86_400_000 }])));
      await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json([])));
      await page.route('**/api/offers/5/counter', (r) => r.fulfill(json({ code, message: 'Refused by the server' }, 400)));
      await page.goto('/offers');
      await page.getByRole('button', { name: /^Counter/ }).click({ timeout: 20_000 });
      const field = page.getByLabel('Counter-offer amount');
      await field.fill('3');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(page.getByText('Refused by the server').first()).toBeVisible();
      await expect(field).toHaveCount(open);
      if (open) await expect(field).toHaveValue('3');
    });
  }

  test('Sell opens on Platform Inventory when only that has items, and a tab click sticks', async ({ page }) => {
    await signedIn(page);
    await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ count: 0, items: [] })));
    await page.route('**/api/listings/inventory*', (r) => r.fulfill(json([
      { id: 7, status: 'SOLD', price: 3, item: { id: 12, name: 'Held Hat', category: 'Hats', lowestPrice: 3 } }])));
    await page.goto('/sell');
    const platform = page.getByRole('button', { name: /^Platform Inventory/ });
    await expect(platform).toHaveAttribute('aria-pressed', 'true', { timeout: 20_000 });
    await page.getByRole('button', { name: /^Steam Inventory/ }).click();
    await expect(platform).toHaveAttribute('aria-pressed', 'false');
  });

  test('a cancelled sale links the seller to the item he can list again', async ({ page }) => {
    await signedIn(page);
    await page.route('**/api/trades*', (r) => r.fulfill(json([{
      id: 3, listingId: 9, itemId: 12, itemName: 'Back Hat', buyerUserId: 2, sellerUserId: 1, price: 5, feeAmount: 0.1,
      state: 'CANCELLED', cancelledBy: 'BUYER', createdAt: Date.now(), updatedAt: Date.now(), counterpartyName: 'Buyer' }])));
    await page.goto('/profile/trades');
    await expect(page.getByRole('link', { name: 'List it again' })).toHaveAttribute('href', '/sell?source=internal', { timeout: 20_000 });
  });

  test('bid chips never offer more than an open Buy Now price', async ({ page }) => {
    await page.goto('/');   // real listing as the base, dressed as an auction
    const all = await (await page.request.get('/api/listings?limit=100')).json();
    const base = all.find((l) => l.listingType === 'AUCTION' && l.status === 'ACTIVE');
    test.skip(!base, 'no live auction in this data');
    const a = { ...base, price: 4.8, currentBid: null, bidCount: 0, buyNowPrice: 5, sellerUserId: 99 };
    await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ ...ME, tradeUrl: 'x' })));
    await page.route(`**/api/listings/${base.id}`, (r) => r.fulfill(json(a)));
    await page.route(`**/api/listings/item/${base.item.id}*`, (r) => r.fulfill(json([a])));
    await page.route(`**/api/bids/listing/${base.id}*`, (r) => r.fulfill(json([])));
    await page.goto(`/item/${base.item.id}`);
    const chips = page.locator('button.price-suggest-chip');
    await expect(chips.first()).toBeVisible({ timeout: 20_000 });
    // The steps follow the price: +$0.25 and +10% would pass $5 here.
    await expect(chips.locator('.price-suggest-chip-label')).toHaveText(['Min', '+$0.10']);
  });
});
