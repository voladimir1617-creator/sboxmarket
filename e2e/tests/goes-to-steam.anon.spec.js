// @ts-check
const { test, expect } = require('@playwright/test');

// A copy SkinBox sells itself can never be moved to Steam. Cards marked it
// "Instant", the copies list said nothing, and the cart said its money was held
// until a trade that never opens.
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const it = { id: 5, name: 'Copy Hat', rarity: 'Standard', category: 'Hats', lowestPrice: 2, isListed: true, supply: 2, totalSold: 3 };
const row = (id, sellerUserId, price) => ({ id, item: it, price, status: 'ACTIVE', listingType: 'BUY_NOW', sellerUserId,
  sellerName: sellerUserId ? 'AtlasTrades' : 'SkinBox', listedAt: Date.now() - 86400_000, bidCount: 0, currentBid: null });

test('every market card says where its copy goes, and none says Instant', async ({ page }) => {
  await page.goto('/market');
  const cards = page.locator('.listing-grid > .grid-card');
  await expect(cards.first()).toBeVisible({ timeout: 15_000 });
  await expect(cards.locator('[data-goes]')).toHaveCount(await cards.count());
  await expect(cards.locator('[data-goes="stays"]').first()).toHaveText('Stays on SkinBox');
  await expect(cards.locator('[data-goes="steam"]').first()).toHaveText('Goes to Steam');
  await expect(cards.filter({ hasText: 'Instant' })).toHaveCount(0);
});

test('the Goes to Steam filter is asked of the server, kept in the address and removable', async ({ page }) => {
  await page.goto('/market');
  const cards = page.locator('.listing-grid > .grid-card');
  await expect(cards.locator('[data-goes="stays"]').first()).toBeVisible({ timeout: 15_000 });
  const asked = page.waitForRequest((r) => /\/api\/listings\?/.test(r.url()) && r.url().includes('steam=1'));
  await page.locator('.sidebar').getByRole('button', { name: 'Goes to Steam', exact: true }).click();
  await asked;
  await expect(cards.locator('[data-goes="stays"]')).toHaveCount(0);
  await expect(cards.first()).toBeVisible();
  await expect(page).toHaveURL(/[?&]steam=1/);
  await page.reload();
  await expect(cards.first()).toBeVisible({ timeout: 15_000 });
  await expect(cards.locator('[data-goes="stays"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Remove Goes to Steam filter' }).click();
  await expect(cards.locator('[data-goes="stays"]').first()).toBeVisible();
  await expect(page).not.toHaveURL(/steam=1/);
});

test('each row of the copies list says where that copy goes', async ({ page }) => {
  await page.route('**/api/items/5', (r) => r.fulfill(json(it)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([row(70, null, 2), row(71, 2, 3)])));
  await page.goto('/item/5');
  await expect(page.locator('[data-listing-id="70"] [data-goes]')).toHaveText('Stays on SkinBox', { timeout: 15_000 });
  await expect(page.locator('[data-listing-id="71"] [data-goes]')).toHaveText('Goes to Steam');
});

for (const [name, want, summary] of [
  ['only SkinBox copies', ['stays'], 'Yours as soon as you pay'],
  ['a mixed cart', ['stays', 'steam'], 'For what goes to Steam'],
  ['only player copies', ['steam'], 'Held until the trade completes'],
]) {
  test(`cart, ${name}: rows and summary say what is true of them`, async ({ page }) => {
    await page.goto('/market');
    const cards = page.locator('.listing-grid > .grid-card');
    await expect(cards.first()).toBeVisible({ timeout: 15_000 });
    for (const goes of want) {
      await cards.filter({ has: page.locator(`[data-goes="${goes}"]`) }).filter({ has: page.locator('.grid-cart-btn') })
        .first().locator('.grid-cart-btn').click();
    }
    await page.goto('/cart');
    await expect(page.locator('.cart-row [data-goes]')).toHaveCount(want.length, { timeout: 15_000 });
    for (const goes of want) await expect(page.locator(`.cart-row [data-goes="${goes}"]`)).toHaveCount(1);
    await expect(page.locator('.cart-summary')).toContainText(summary);
    if (!want.includes('steam')) await expect(page.locator('.cart-summary')).not.toContainText('escrow');
  });
}
