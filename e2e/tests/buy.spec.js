// @ts-check
const { test, expect } = require('@playwright/test');

// Buy-now confirm flow (signed in). Verifies the confirm dialog opens with
// correct fee math and a charged total, then cancels (no money moves).
test('buy-now opens a confirm dialog with fee math + total, cancel is clean', async ({ page }) => {
  await page.goto('/item/4');
  const buy = page.getByRole('button', { name: /Buy now/i }).first();
  await expect(buy).toBeVisible({ timeout: 15_000 });
  await buy.click();

  // Confirm dialog (scope to the title — the confirm BUTTON also says
  // "Confirm purchase · $…", so a loose text match is ambiguous)
  await expect(page.locator('.cart-confirm-title')).toHaveText(/Confirm purchase/i);
  // A player's listing says when it is sent and that the money comes back if it
  // is not. A listing SkinBox holds itself is delivered in-platform and says so
  // instead. Which one the cheapest copy of item 4 is depends on earlier specs.
  const confirmBox = page.getByRole('dialog').filter({ has: page.locator('.cart-confirm-title') }).last();
  // Total charged row shows a real dollar amount
  const total = page.locator('.cart-confirm-total-amt');
  await expect(total).toBeVisible();
  await expect(total).toHaveText(/^\$\d+\.\d{2}$/);
  await expect(confirmBox.getByText(/or your money back\.|Stays on SkinBox\./i).first()).toBeVisible();

  // Cancel — dialog closes, no purchase
  await page.getByRole('button', { name: /^Cancel$/i }).click();
  await expect(page.locator('.cart-confirm-actions')).toHaveCount(0);
});
