// @ts-check
const { test, expect } = require('@playwright/test');

// What an item costs by card is told before sign-in, by the wallet's own sums,
// and never where no card can be charged (2026-12-30).
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const TERMS = { active: true, depositFeePercent: 2.9, depositFeeFixed: 0.3, minDeposit: 4.23, maxDeposit: 5000 };

async function setup(page, price, cardTerms) {
  const item = { id: 737373, name: 'Card Hat', category: 'Hats', rarity: 'Standard', lowestPrice: price };
  const l = { id: 9911, listingType: 'BUY_NOW', status: 'ACTIVE', price, sellerUserId: 999, sellerName: 'StubSeller', listedAt: Date.now(), item };
  await page.route('**/api/listings/delivery-policy', (r) => r.fulfill(json({ sellerResponseDays: 3, buyerConfirmDays: 8, saleHoldDays: 8, cardTerms })));
  await page.route('**/api/listings/item/737373*', (r) => r.fulfill(json([l])));
  await page.route(/\/api\/items\/737373$/, (r) => r.fulfill(json(item)));
  await page.route(/\/api\/listings\/check-active$/, (r) => r.fulfill(json([{ id: l.id, active: true, price }])));
  await page.addInitScript((c) => localStorage.setItem('sb_cart', JSON.stringify(c)),
    [{ id: l.id, itemId: item.id, name: item.name, price: String(price), thumb: null, sellerUserId: 999, sellerName: 'StubSeller' }]);
}

for (const [price, words] of /** @type {[number, string][]} */ ([
  [16.34, "By card: $17.13, with Stripe's $0.79 fee."],
  [1.31, "By card: $4.23, the smallest deposit. $0.42 is Stripe's fee, $2.50 is left to spend."],
])) {
  test(`signed out, ${price} by card stands on the item and in the cart`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setup(page, price, TERMS);
    await page.goto('/item/737373');
    await expect(page.getByTestId('card-price')).toHaveText(words);
    await page.goto('/cart');
    await expect(page.getByTestId('card-price')).toHaveText(words);
    await expect(page.locator('.cart-summary')).toContainText(/buying fee\s*None/);
    // The deposit the wallet page fills in, from the same schedule.
    const dep = await page.evaluate(async ([p, t]) => (await import('/js/utils.js')).depositFor({ feeSchedule: t }, p), /** @type {const} */ ([price, TERMS]));
    expect(words).toContain(`$${dep}`);
  });
}

test('no card price where cards are off, nor for more than one deposit can be', async ({ page }) => {
  await setup(page, 16.34, null);
  await page.goto('/item/737373');
  await expect(page.locator('.item-rail-actions-buy')).toBeVisible();
  await page.goto('/cart');
  await expect(page.locator('.cart-summary')).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByTestId('card-price')).toHaveCount(0);
  const texts = await page.evaluate(async (t) => {
    const { cardPriceText: c } = await import('/js/utils.js');
    return [c(t, 6000), c({ ...t, active: false }, 5), c(undefined, 5), c(t, 0)];
  }, TERMS);
  expect(texts).toEqual([null, null, null, null]);
});
