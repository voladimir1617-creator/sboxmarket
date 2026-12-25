// @ts-check
const { test, expect } = require('@playwright/test');

// Make-offer (bargain) validation (signed in): the offer must be BELOW the
// asking price. An over-asking offer keeps Send disabled; a valid one enables it.
test('bargain dialog blocks over-asking offers, allows below-asking', async ({ page }) => {
  await page.goto('/item/4');
  const bargain = page.getByRole('button', { name: /Make an offer/i }).first();
  await expect(bargain).toBeVisible({ timeout: 15_000 });
  await bargain.click();

  // Offer dialog: input + quick-discount chips + Send Offer
  // The label names the asking price it must be below. Demo prices follow the
  // saved Steam prices, so read the figure instead of assuming one.
  const label = page.getByText(/must be below the \$[\d.]+ asking price/i).last();
  await expect(label).toBeVisible();
  const ask = Number((await label.innerText()).match(/below the \$([\d.]+) asking/)[1]);
  expect(ask).toBeGreaterThan(0.02);
  const send = page.getByRole('button', { name: /Send Offer/i });
  const input = page.locator('input[type="number"], input[inputmode="decimal"]').first();
  await expect(input).toBeVisible();

  // Over the asking price, or exactly at it → Send disabled
  await input.fill((ask + 5).toFixed(2));
  await expect(send).toBeDisabled();
  await input.fill(ask.toFixed(2));
  await expect(send).toBeDisabled();

  // One cent below it → Send enabled
  await input.fill((ask - 0.01).toFixed(2));
  await expect(send).toBeEnabled();
});
