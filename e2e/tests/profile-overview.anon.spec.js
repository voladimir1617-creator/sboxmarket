// @ts-check
const { test, expect } = require('@playwright/test');

// Profile opens on an overview (name, balance, held money, what needs you, the
// last purchases); every field sits on Personal Info. On a phone the cart keeps
// its total and Checkout above the bottom bar. Every answer is stubbed.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const URL_OK = 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=AbCdEf12';
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, steamId64: '76561190000000003', tradeUrl: URL_OK };
const NOW = Date.now();

async function signedIn(page, user = ME, profile = {}) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(user)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: 100, bidsAmount: 12.5, currency: 'USD' })));
  await page.route('**/api/wallet/transactions*', (r) => r.fulfill(json([
    { id: 1, type: 'PURCHASE', status: 'COMPLETED', amount: 9.18, listingId: 71, description: 'Bought Wizard Hat from dave', createdAt: NOW }])));
  await page.route(/\/api\/trades(\?.*)?$/, (r) => r.fulfill(json([
    { id: 8, listingId: 71, itemId: 5, itemName: 'Wizard Hat', buyerUserId: 3, sellerUserId: 9, price: 9.18, state: 'PENDING_BUYER_CONFIRM', createdAt: NOW }])));
  await page.route('**/api/offers/counts', (r) => r.fulfill(json({ incomingPending: 2, countersAwaiting: 0 })));
  await page.route('**/api/profile/me', (r) => r.fulfill(json({ user, twoFactorEnabled: false,
    stats: { totalPurchased: 30, purchasesInEscrow: 9.18, totalSold: 5, salesInEscrow: 0.66, net: -25 }, portfolio: { totalValue: 4 },
    accountStanding: { state: 'good', label: 'Good', note: 'No restrictions on your account.' }, ...profile })));
}

test('the overview leads with money, what needs you and the last purchases', async ({ page }) => {
  await signedIn(page);
  await page.goto('/profile');
  const main = page.getByRole('tabpanel', { name: 'Overview' });
  await expect(main.locator('.profile-balance')).toHaveText('$100.00', { timeout: 20_000 });
  const fact = (label) => main.locator('.profile-facts > div').filter({ hasText: label }).locator('dd');
  await expect(fact('Behind your winning bids')).toHaveText('$12.50');
  await expect(fact('In escrow, items you bought')).toHaveText('$9.18');
  await expect(fact('In escrow, items you sold')).toHaveText('$0.66');
  await expect(fact('Paid, less refunds')).toHaveText('$30.00');
  await expect(fact('Sales minus purchases')).toHaveText('−$25.00');
  await expect(main.getByRole('link', { name: '1 trade waits for you' })).toHaveAttribute('href', '/profile/trades');
  await expect(main.getByRole('link', { name: '2 offers to answer' })).toHaveAttribute('href', '/profile/offers');
  await expect(main.getByRole('link', { name: /Wizard Hat.*from dave.*\$9\.18/ })).toHaveAttribute('href', '/item/5');
  // The settings are on their own page, once.
  await expect(main.locator('.profile-row')).toHaveCount(0);
  await main.getByRole('button', { name: 'Hide amounts' }).click();
  await expect(main).not.toContainText(/\$\d/);
});

test('good standing shows no "Poor, At Risk, Banned" scale', async ({ page }) => {
  await signedIn(page);
  await page.goto('/profile');
  const card = page.getByTestId('account-standing');
  await expect(card).toContainText('No restrictions on your account.', { timeout: 20_000 });
  await expect(card).toContainText('Excellent starts at 10 completed sales.');
  await expect(card).not.toContainText(/Poor|At Risk|Banned/);
});

for (const [query, user, field] of /** @type {[string, any, string][]} */ ([
  ['set=trade-url', { ...ME, tradeUrl: '' }, '#profile-trade-url-input'],
  ['set=trade-url', ME, 'button[aria-label="Edit Steam trade URL"]'],
  ['set=email', ME, '#profile-email-input'],
  ['set=verify', { ...ME, email: 'a@b.co', emailVerified: false }, '#profile-email-code-input'],
])) {
  test(`/profile?${query} lands on ${field}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signedIn(page, user);
    await page.goto('/profile?' + query);
    await expect(page.locator(field)).toBeFocused({ timeout: 20_000 });
    await expect(page.locator(field)).toBeInViewport({ ratio: 1 });
    await expect(page).toHaveURL(/\/profile\/personal$/);
  });
}

test('an email link still verifies, and ends on Personal Info', async ({ page }) => {
  await signedIn(page);
  let sent = '';
  await page.route('**/api/profile/email/verify', (r) => { sent = r.request().postData() || ''; return r.fulfill(json({ verified: true })); });
  await page.goto('/profile?verify=abc123');
  await expect(page.locator('.sale-toast')).toContainText('Email verified', { timeout: 20_000 });
  expect(sent).toContain('abc123');
  await expect(page).toHaveURL(/\/profile\/personal$/);
  await expect(page.getByRole('tab', { name: 'Personal Info' })).toHaveAttribute('aria-selected', 'true');
});

test('a phone cart keeps Total and Checkout above the bottom bar', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page);
  const cart = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ id: 500 + n, name: 'Hat ' + n, price: n, sellerName: 'dave', sellerUserId: 9, itemId: n }));
  await page.addInitScript((c) => {
    localStorage.setItem('sb_cart', JSON.stringify(c)); localStorage.setItem('sb_cart_synced:3', '1');
  }, cart);
  await page.route('**/api/cart', (r) => r.fulfill(json(cart.map((c) => c.id))));
  await page.route('**/api/listings/check-active', (r) => r.fulfill(json(cart.map((c) => ({ id: c.id, active: true, price: c.price })))));
  await page.goto('/cart');
  const bar = page.getByRole('region', { name: 'Checkout' });
  await expect(bar).toContainText('$36.00', { timeout: 20_000 });
  const [b, nav] = [await bar.boundingBox(), await page.locator('.csfloat-mobile-nav').boundingBox()];
  expect(Math.abs(b.y + b.height - nav.y)).toBeLessThanOrEqual(1);
  await expect(page.locator('.cart-row').first()).not.toContainText('Listing #');
  expect((await page.locator('.cart-row').first().boundingBox()).height).toBeLessThanOrEqual(100);
  await bar.getByRole('button', { name: 'Checkout' }).click();
  await expect(page.getByRole('dialog')).toContainText('$36.00');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  // At the summary its own button takes over.
  await page.locator('.cart-pay').scrollIntoViewIfNeeded();
  await page.evaluate(() => document.querySelector('.cart-pay')?.scrollIntoView({ block: 'center' }));
  await expect(bar).toHaveCount(0);
});
