// @ts-check
const { test, expect } = require('@playwright/test');

// Trust-and-safety pass (2026-10-14): lines on our own pages that claimed
// more than the build can back, and safety advice a phone could not see.

test('home metrics are headed by what they count, not by traders we do not have', async ({ page }) => {
  await page.goto('/');
  const eyebrow = page.locator('.csfloat-home-metrics-eyebrow');
  await expect(eyebrow).toHaveText('SkinBox in numbers', { timeout: 15_000 });
  await expect(page.locator('body')).not.toContainText('Trusted by s&box traders');
});

test('the footer badge states no TLS version', async ({ page }) => {
  await page.goto('/');
  const badge = page.locator('footer.site-footer .trust-badge');
  await expect(badge).toBeVisible({ timeout: 15_000 });
  await expect(badge).not.toContainText('TLS');
  // Nor claims about signing, prices or sellers that nobody can check.
  await expect(badge).toContainText('Payments held in escrow');
  const footer = page.locator('footer.site-footer');
  await expect(footer).not.toContainText(/webhook/i);
  await expect(footer).not.toContainText(/real-time prices|verified sellers/i);
});

test('the Help Center answers "How do I avoid scams?" and claims no signed writes', async ({ page }) => {
  await page.goto('/help');
  await expect(page.getByTestId('help-faq-group').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('body')).not.toContainText('Every write is signed');
  await page.getByRole('button', { name: /How do I avoid scams/ }).click();
  const answer = page.locator('.help-faq-a');
  await expect(answer).toContainText('never asks for your Steam password');
  await expect(answer).toContainText('Profile → Developers are a different thing');
});

// The buyer's trade row showed the offer code with its meaning only in a
// tooltip, which a phone never shows. The sentence is now on the row.
test('a delivery code on a trade row comes with its meaning as visible text', async ({ page }) => {
  const me = await (await page.request.get('/api/auth/steam/me')).json();
  const now = Date.now();
  await page.route(/\/api\/trades(\?.*)?$/, (route) => route.fulfill({
    json: [{
      id: 990001, listingId: 990001, itemId: 12, itemName: 'Vintage Design Crop Top',
      buyerUserId: me.id, sellerUserId: me.id + 1000, price: 15.0, feeAmount: 0.3,
      state: 'PENDING_BUYER_CONFIRM', createdAt: now - 3600_000, updatedAt: now - 600_000,
      sentAt: now - 600_000, expiresAt: now + 7 * 86400_000, unreadCount: 0,
      deliveryCode: 'K7Q2', counterpartyName: 'GhostlyDeals',
      botSteamId: '76561190000000001', botName: 'SkinBox fake bot'
    }]
  }));
  await page.goto('/profile/trades');
  await expect(page.locator('.bot-code-value')).toHaveText('K7Q2', { timeout: 15_000 });
  await expect(page.getByTestId('bot-code-note')).toBeVisible();
  // The code alone is not proof: the note also sends the buyer to the sender.
  await expect(page.getByTestId('bot-code-note'))
    .toHaveText("Our bot's trade offer message ends with this code. Accept an offer for this item only if it has this code and comes from our bot's Steam profile; decline any other.");
  const from = page.getByTestId('bot-code-from');
  await expect(from).toHaveText('From our bot: SkinBox fake bot');
  await expect(from.getByRole('link')).toHaveAttribute('href', 'https://steamcommunity.com/profiles/76561190000000001');
});

// Without the bot's account on the payload the code stands alone: no
// "From our bot" line pointing nowhere.
test('a delivery code with no known bot account shows no sender line', async ({ page }) => {
  const me = await (await page.request.get('/api/auth/steam/me')).json();
  const now = Date.now();
  await page.route(/\/api\/trades(\?.*)?$/, (route) => route.fulfill({
    json: [{
      id: 990002, listingId: 990002, itemId: 12, itemName: 'Vintage Design Crop Top',
      buyerUserId: me.id, sellerUserId: me.id + 1000, price: 15.0, feeAmount: 0.3,
      state: 'PENDING_BUYER_CONFIRM', createdAt: now - 3600_000, updatedAt: now - 600_000,
      sentAt: now - 600_000, expiresAt: now + 7 * 86400_000, unreadCount: 0,
      deliveryCode: 'K7Q3', counterpartyName: 'GhostlyDeals'
    }]
  }));
  await page.goto('/profile/trades');
  await expect(page.locator('.bot-code-value')).toHaveText('K7Q3', { timeout: 15_000 });
  await expect(page.getByTestId('bot-code-from')).toHaveCount(0);
});

// The local server has no escrow bot. The help used to tell every buyer to
// refuse any offer that was not from our bot, so every real one.
test('without a bot the Help Center never sends anyone to one', async ({ page }) => {
  await page.goto('/help');
  const body = page.locator('body');
  await expect(body).toContainText('Send the item when it sells', { timeout: 15_000 });
  await expect(body).not.toContainText('Send the item to our bot');
  await page.getByRole('button', { name: /How do I avoid scams/ }).click();
  await expect(page.locator('.help-faq-a')).toContainText('SkinBox has no trade bot');
});

test('the Help Center walks a seller through a first listing', async ({ page }) => {
  await page.route('**/api/custody', (r) => r.fulfill({ json: { custodial: true, mode: 'BOT_CUSTODY' } }));
  await page.goto('/help');
  await expect(page.getByTestId('help-first-listing')).toHaveText(/Your first listing/, { timeout: 15_000 });
  const body = page.locator('body');
  await expect(body).toContainText('Send the item to our bot');
  await page.getByRole('button', { name: /How do I avoid scams/ }).click();
  await expect(page.locator('.help-faq-a')).toContainText('steamcommunity.com/dev/apikey');
});

// No payment processor is connected in test mode, so the footer names none.
test('the footer carries no "Powered by stripe" badge', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('footer.site-footer .trust-badge')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('footer.site-footer .stripe-badge')).toHaveCount(0);
});
