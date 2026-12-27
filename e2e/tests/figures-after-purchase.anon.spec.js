// @ts-check
const { test, expect } = require('@playwright/test');

/** Counts and prices a shopper reads on one page must match the next one,
 *  straight after a purchase and without waiting for a sweep or a cache. */

test('the front page makes no promise about SkinBox stock', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('Your payment sits in escrow until the item is yours.')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('body')).not.toContainText(/SkinBox stock|on the spot/);
});

test('the age of a Steam price is told by the server clock, not the device', async ({ page }) => {
  await page.goto('/market');
  const note = await page.evaluate(async () => {
    const src = [...document.querySelectorAll('script[type=module][src], link[rel=modulepreload]')]
      .map(e => e.src || e.href).find(u => /\/js\/utils\.js/.test(u)) || '/js/utils.js';
    const u = await import(src);
    const day = 86_400_000, server = Date.now() + day;
    u.noteServerClock(server);
    return u.steamPriceNote({ steamStatus: 'PRICED', steamPrice: null, steamReference: 5, steamUpdatedAt: server - 20 * 3_600_000 });
  });
  expect(note).toBe('Last Steam price $5.00, 20h ago');
});
