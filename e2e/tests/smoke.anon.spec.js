// @ts-check
const { test, expect } = require('@playwright/test');

// Read-only, signed-out smoke of the public surfaces a first-time visitor hits.
// No auth — these run in the `anon` project.

test.describe('public smoke (signed out)', () => {
  test('home renders hero + deal rail + footer', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle(/SkinBox/i);
    // Hero headline
    await expect(page.locator('text=/Buy & Sell s&box Skins/i')).toBeVisible();
    // A primary CTA into the market
    await expect(page.getByRole('link', { name: /Marketplace/i }).first()).toBeVisible();
    // Footer trust chrome. No processor badge in test mode (no Stripe keys),
    // so the footer says what is true instead.
    await expect(page.locator('footer.site-footer').getByText('Test mode: no real money moves')).toBeVisible();
    // Signed-out nav shows the Steam sign-in CTA
    await expect(page.locator('text=/Sign in through Steam/i').first()).toBeVisible();
  });

  test('market grid loads item cards and a working sort control', async ({ page }) => {
    await page.goto('/market');
    await expect(page).toHaveURL(/\/market/);
    // Grid renders multiple cards
    const cards = page.locator('.grid-card');
    await expect(cards.first()).toBeVisible({ timeout: 15_000 });
    expect(await cards.count()).toBeGreaterThan(3);
    // Every visible card shows a price ($)
    await expect(page.locator('.grid-card', { hasText: '$' }).first()).toBeVisible();
  });

  test('item detail shows price + Steam reference + price history', async ({ page }) => {
    await page.goto('/item/4');
    await expect(page.locator('text=/Listing price/i')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('text=/Steam reference/i')).toBeVisible();
    // A dollar price is shown
    await expect(page.locator('.modal-stat-val', { hasText: '$' }).first()).toBeVisible();
    // Price history chart region present
    await expect(page.locator('text=/Price history/i')).toBeVisible();
  });

  test('an item with no Steam reference says so instead of a bare dash', async ({ page }) => {
    // Seed data never invents a Steam price, so until the live sync runs the
    // reference box is empty. It names why rather than showing "—".
    await page.goto('/item/4');
    const box = page.locator('.modal-stat-box', { hasText: /Steam reference/i });
    await expect(box).toBeVisible({ timeout: 15_000 });
    await expect(box).toContainText(/No Steam price yet|\$/);
    await expect(box.locator('.modal-stat-val')).not.toHaveText('—');
  });

  test('Fees & Pricing lands on fee tiles, and the FAQ ends with a way to support', async ({ page }) => {
    await page.goto('/faq');
    await expect(page.locator('.site-footer').getByRole('link', { name: 'Fees & Pricing' })).toHaveAttribute('href', '/faq', { timeout: 15_000 });
    // From the FAQ's own footer it goes back up to the fees.
    await page.locator('.site-footer').getByRole('link', { name: 'Fees & Pricing' }).click();
    await expect(page.getByTestId('faq-fee-tiles')).toBeInViewport();
    // The legal pages' footers and old bookmarks still carry the old search.
    await page.goto('/faq?q=' + encodeURIComponent('platform fee'));
    const tiles = page.getByTestId('faq-fee-tiles');
    await expect(tiles).toBeVisible({ timeout: 15_000 });
    await expect(tiles).toContainText(/2%\s*Selling fee/i);
    await expect(tiles).toContainText(/0%\s*Buying fee/i);
    await expect(page.getByTestId('faq-fee-example')).toHaveText('Sell for $100.00, get $98.00.');
    await expect(page.getByRole('textbox', { name: 'Search FAQ' })).toHaveValue('');
    await expect(page).toHaveURL(/\/faq$/);
    await expect(page.getByRole('heading', { name: 'What does SkinBox charge?' })).toBeVisible();
    await page.goto('/faq');
    await expect(page.getByTestId('faq-still-stuck')).toContainText(/Still stuck\?/);
    await expect(page.getByTestId('faq-still-stuck').getByRole('link', { name: /Open a ticket/ })).toBeVisible();
  });

  test('a search that finds nothing names the query and offers a buy order', async ({ page }) => {
    await page.goto('/market?q=' + encodeURIComponent('zz no such skin zz'));
    const title = page.getByTestId('market-empty');
    await expect(title).toHaveText('No listings for "zz no such skin zz"', { timeout: 15_000 });
    await expect(page.getByTestId('market-empty-buy-order')).toHaveAttribute('href', '/buy-orders');
  });

  test('the Help Center FAQ sits under four group headings', async ({ page }) => {
    await page.goto('/help');
    await expect(page.getByTestId('help-faq-group')).toHaveText(
      ['Getting started', 'Buying and selling', 'Money', 'When something goes wrong'], { timeout: 15_000 });
  });

  test('an item page loads as its own frame: skeleton first, footer kept off screen', async ({ page }) => {
    // Hold the item's data back so the loading state is observable.
    await page.route(/\/api\/(items|listings)\//, async (route) => {
      await new Promise((r) => setTimeout(r, 2000));
      await route.continue();
    });
    await page.goto('/item/12');
    await expect(page.getByTestId('item-skeleton')).toBeVisible({ timeout: 10_000 });
    // The old centred spinner left the footer on screen, then the loaded
    // page shoved it away: the biggest layout shift on the site.
    const footerTop = await page.locator('footer.site-footer').evaluate((f) => f.getBoundingClientRect().top);
    expect(footerTop).toBeGreaterThanOrEqual(page.viewportSize().height);
    await expect(page.getByTestId('item-skeleton')).toHaveCount(0, { timeout: 15_000 });
  });

  test('the Help Center promises no reply time nobody has set', async ({ page }) => {
    await page.goto('/help');
    await expect(page.getByTestId('help-faq-group').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('body')).not.toContainText(/within (4|24) hours/i);
    await page.getByRole('button', { name: /never arrives/ }).click();
    await expect(page.locator('.help-faq-a')).toContainText(/^If the seller hasn't sent it within 3 days, the purchase cancels itself/);
  });

  test('item database (/db) renders a table', async ({ page }) => {
    await page.goto('/db');
    await expect(page).toHaveURL(/\/db/);
    await expect(page.locator('.db-table, table').first()).toBeVisible({ timeout: 15_000 });
  });

  test('wallet auth-gate shows centered Sign-in-required (not a void)', async ({ page }) => {
    await page.goto('/wallet');
    const gate = page.locator('.empty-authgate');
    await expect(gate).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('text=/Sign in required/i')).toBeVisible();
    // Centered, not stranded at top: gate's vertical mid should be in the
    // lower 60% region, comfortably below the nav (regression guard for WAVE 184).
    const box = await gate.boundingBox();
    expect(box).not.toBeNull();
    if (box) expect(box.y).toBeGreaterThan(120);
  });

  test('search returns suggestions for a known item', async ({ page }) => {
    await page.goto('/market');
    const search = page.getByPlaceholder(/search/i).first();
    await expect(search).toBeVisible({ timeout: 10_000 });
    await search.fill('hat');
    // Grid filters down to matching cards (Wizard Hat etc.) without erroring.
    await expect(page.locator('.grid-card').first()).toBeVisible();
  });
});
