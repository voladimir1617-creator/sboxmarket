const { test, expect } = require('@playwright/test');

// A loadout could only be bought by opening its items one by one, and its own
// page had no way to copy its link.
test('a loadout goes in the cart as a set, without what cannot be bought', async ({ page }) => {
  await page.goto('/loadout/1');
  await expect(page.locator('.loadout-slot-price').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Copy link', exact: true })).toBeVisible();
  const { slots } = await (await page.request.get('/api/loadouts/1')).json();
  const buyable = slots.filter((s) => s.buyNow).length;
  test.skip(buyable === 0, 'nothing in this set is for sale');
  const add = page.getByRole('button', { name: /^Add \d+ items? to cart$/ });
  await expect(add).toHaveText(new RegExp(`^Add ${buyable} item`));
  await add.click();
  await expect(page.getByText(`Added ${buyable} item`).first()).toBeVisible();
  const cart = () => page.evaluate(() => JSON.parse(localStorage.getItem('sb_cart') || '[]').map((r) => r.itemId).sort());
  expect(await cart()).toEqual(slots.filter((s) => s.buyNow).map((s) => s.itemId).sort());

  await add.click();
  await expect(page.getByText(/already in your cart/).first()).toBeVisible();
  expect((await cart()).length).toBe(buyable);
});
