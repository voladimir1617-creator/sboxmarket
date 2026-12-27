// @ts-check
const { test, expect } = require('@playwright/test');

// An anonymous shop's answer leaves out what would tie it to its masked
// listings; the stall must read well without it.
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

test('an anonymous stall shows no empty or untrue figures', async ({ page }) => {
  await page.route('**/api/listings/stall/9', (r) => r.fulfill(json({
    seller: { id: 9, displayName: 'dave', completedTrades: 12, failedTrades: 0, completionRate: 100, joinedAt: Date.now() - 9e9, lastListedAt: null, lastSoldAt: null },
    listings: [], anonymousShop: true, count: null, away: true, awayCount: 0, rating: { count: 1, average: 5 } })));
  await page.route('**/api/listings/stall/9/recent-sales**', (r) => r.fulfill(json([])));
  await page.route('**/api/reviews/user/9**', (r) => r.fulfill(json([
    { id: 1, rating: 5, comment: 'Quick and friendly', fromDisplayName: 'Bo', itemName: null, createdAt: Date.now(), helpfulCount: 0 }])));
  await page.goto('/stall/9');
  await expect(page.getByTestId('stall-anonymous')).toBeVisible();
  await expect(page.locator('[data-stat="completed"]')).toContainText('12');
  const labels = page.locator('.stall-stat-label');
  for (const gone of ['Active listings', 'Last listed', 'Last sale']) await expect(labels.filter({ hasText: gone })).toHaveCount(0);
  await expect(page.locator('.stall-hero')).not.toContainText(/NaN|null|undefined/);
  await expect(page.locator('.stall-away-banner')).not.toContainText(/temporarily hidden/);
  await expect(page.getByText('Quick and friendly')).toBeVisible();
  await expect(page.locator('.stall-review-item')).toHaveCount(0);
});

test('an ordinary stall still says how many listings it has', async ({ page }) => {
  await page.route('**/api/listings/stall/9', (r) => r.fulfill(json({ seller: { id: 9, displayName: 'dave' }, listings: [], count: 0 })));
  await page.goto('/stall/9');
  await expect(page.locator('.stall-stat', { hasText: 'Active listings' })).toContainText('0');
});
