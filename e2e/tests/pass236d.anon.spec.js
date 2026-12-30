// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 236d: Profile > Trades offered the buyer Cancel on a
// hand-delivered trade the seller had already accepted (PENDING_SELLER_SEND).
// The server refuses that cancel (BUYER_CANT_CANCEL_AFTER_ACCEPT), so the
// button could only fail. The buyer keeps Cancel before acceptance and while
// an automated (bot) send is pending; the seller keeps it in both states.

const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function signedIn(page, trades) {
  await page.addInitScript(() => {
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/trades', (r) => r.fulfill(json(trades)));
}

const base = { counterpartyName: 'dave', itemName: 'Police Hat', price: 4.23, listingId: 76,
  createdAt: Date.now() - 3600e3, updatedAt: Date.now() };
const cancelBtn = (page) => page.getByRole('button', { name: 'Cancel', exact: true });

test.describe('pass236d · buyer Cancel on Profile > Trades (stubbed)', () => {
  test('a buyer gets no Cancel on a hand-delivered trade the seller accepted', async ({ page }) => {
    await signedIn(page, [{ ...base, id: 601, state: 'PENDING_SELLER_SEND', sellerUserId: 7, buyerUserId: ME.id }]);
    await page.goto('/profile/trades');
    await expect(page.getByText('Police Hat').first()).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: /^Details of/ }).first().click({ timeout: 20_000 });
    await expect(cancelBtn(page)).toHaveCount(0);
  });

  test('a buyer keeps Cancel before the seller accepts and while a bot send is pending', async ({ page }) => {
    await signedIn(page, [{ ...base, id: 602, state: 'PENDING_SELLER_ACCEPT', sellerUserId: 7, buyerUserId: ME.id }]);
    await page.goto('/profile/trades');
    await page.getByRole('button', { name: /^Details of/ }).first().click({ timeout: 20_000 });
    await expect(cancelBtn(page)).toHaveCount(1, { timeout: 20_000 });
  });

  test('a buyer keeps Cancel on a bot-delivered trade awaiting its send', async ({ page }) => {
    await signedIn(page, [{ ...base, id: 603, state: 'PENDING_SELLER_SEND', sellerUserId: 7, buyerUserId: ME.id, botManaged: true }]);
    await page.goto('/profile/trades');
    await page.getByRole('button', { name: /^Details of/ }).first().click({ timeout: 20_000 });
    await expect(cancelBtn(page)).toHaveCount(1, { timeout: 20_000 });
  });

  test('the seller keeps Cancel on an accepted hand-delivered trade', async ({ page }) => {
    await signedIn(page, [{ ...base, id: 604, state: 'PENDING_SELLER_SEND', sellerUserId: ME.id, buyerUserId: 7 }]);
    await page.goto('/profile/trades');
    await page.getByRole('button', { name: /^Details of/ }).first().click({ timeout: 20_000 });
    await expect(cancelBtn(page)).toHaveCount(1, { timeout: 20_000 });
  });
});
