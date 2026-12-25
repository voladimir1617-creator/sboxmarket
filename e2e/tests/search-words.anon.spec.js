// @ts-check
const { test, expect } = require('@playwright/test');

// "hats", "hat wizard" and a typo all said nobody was selling that, with
// Wizard Hat on sale. Reads the demo stock; writes nothing.
const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';

test('words in any order and plurals find the skin', async ({ page }) => {
  await page.goto(`${JAR}/market?q=hats%20wizard`);
  const cards = page.locator('.listing-grid .grid-card-link');
  await expect(cards.first()).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.listing-grid').getByText('Wizard Hat').first()).toBeVisible();
  await expect(cards).toHaveCount(1);
});

test('a typo is offered the skin it was close to', async ({ page }) => {
  await page.goto(`${JAR}/market?q=wizzard`);
  const near = page.getByTestId('market-empty-near');
  await expect(near).toContainText('Did you mean', { timeout: 20_000 });
  await near.getByRole('link', { name: 'Wizard Hat' }).click();
  await expect(page).toHaveURL(/\/item\/\d+$/);
});

test('the suggestion list forgives a typo too', async ({ page }) => {
  await page.goto(`${JAR}/market`);
  await page.getByRole('combobox', { name: /search/i }).first().fill('hallowen');
  await expect(page.locator('#search-suggest-listbox')).toContainText('Halloween Hoodie 2025', { timeout: 20_000 });
});

test('with more pages to load, the listing count says "+" like the item count', async ({ page }) => {
  const row = (id) => ({ id, price: 5, listingType: 'BUY_NOW', status: 'ACTIVE', listedAt: 1, sellerName: 's',
    item: { id: 1 + (id % 40), name: 'Skin ' + (id % 40), category: 'Hats', rarity: 'Standard' } });
  await page.route(/\/api\/listings\?/, (r) => r.fulfill({ contentType: 'application/json',
    body: JSON.stringify(Array.from({ length: 100 }, (_, i) => row(i + 1))) }));
  await page.goto(`${JAR}/market`);
  await expect(page.locator('.results-meta')).toHaveText('40+ items found · 100+ listings', { timeout: 20_000 });
});
