// @ts-check
const { test, expect } = require('@playwright/test');

// What the wallet says about a card deposit once payments are on. All stubbed.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Deposit Tester', signedIn: true, sessionEpoch: 0 };
const tx = (id, status, more = {}) => ({ id, type: 'DEPOSIT', status, amount: 100, feeAmount: 3.2, currency: 'USD', createdAt: Date.now(),
  stripeReference: 'cs_test_' + id, description: 'Card deposit of $100.00, less the $3.20 payment fee', ...more });

async function stub(page, { rows, confirm, connect }) {
  const sent = [];
  let list = rows;
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => {
    const path = new URL(r.request().url()).pathname;
    if (r.request().method() === 'POST') sent.push([path, r.request().postDataJSON()]);
    if (path === '/api/auth/steam/me') return r.fulfill(json(ME));
    if (path === '/api/wallet') return r.fulfill(json({ id: 1, loggedIn: true, balance: 96.8, stripeLive: true, currency: 'USD', dailyDepositCap: 5000,
      dailyDepositRemaining: 5000, pendingDepositAmt: list.filter(t => t.status === 'PENDING').length * 96.8 }));
    if (path === '/api/wallet/transactions') return r.fulfill(json(list));
    if (path === '/api/wallet/connect/status') return r.fulfill(json(connect || {}));
    if (path === '/api/wallet/confirm-deposit') return r.fulfill(confirm);
    if (path === '/api/wallet/deposit/cancel') { list = list.map(t => ({ ...t, status: 'CANCELLED' })); return r.fulfill(json({ status: 'CANCELLED' })); }
    return r.fulfill(json({}));
  });
  return sent;
}

test('an open deposit says what it waits for, and an unpaid one can be cancelled', async ({ page }) => {
  const sent = await stub(page, { rows: [tx(1, 'PENDING')], confirm: json({ code: 'DEPOSIT_NOT_PAID', message: 'This deposit was not paid, so nothing was added to your balance.' }, 400) });
  await page.goto('/wallet');
  const open = page.getByTestId('open-deposit');
  await expect(open).toContainText('$100.00 deposit: This deposit was not paid', { timeout: 20_000 });
  await expect(page.locator('.wallet-pending-chip.deposit')).toContainText('Deposit not paid');
  await open.getByRole('button', { name: 'Cancel it' }).click();
  await expect(open).toHaveCount(0);
  await expect(page.locator('.wallet-pending-chip.deposit')).toHaveCount(0);
  expect(sent).toContainEqual(['/api/wallet/deposit/cancel', { sessionId: 'cs_test_1' }]);
});

test('a deposit the bank is still processing has no cancel button', async ({ page }) => {
  await stub(page, { rows: [tx(1, 'PENDING')], confirm: json({ code: 'DEPOSIT_PROCESSING', message: 'Your bank is still processing this payment.' }, 400) });
  await page.goto('/wallet');
  await expect(page.getByTestId('open-deposit')).toContainText('still processing', { timeout: 20_000 });
  await expect(page.locator('.wallet-pending-chip.deposit')).toContainText('Deposit pending');
  await expect(page.getByRole('button', { name: 'Cancel it' })).toHaveCount(0);
});

test('while the bank confirms a payment, a second one is asked about first', async ({ page }) => {
  const sent = await stub(page, { rows: [tx(1, 'PENDING')], confirm: json({ code: 'DEPOSIT_PROCESSING', message: 'Your bank is still processing this payment.' }, 400) });
  await page.goto('/wallet');
  await expect(page.getByTestId('open-deposit')).toContainText('still processing', { timeout: 20_000 });
  await page.locator('.wallet-amount-input-v2').fill('20');
  await page.locator('.wallet-submit').click();
  const ask = page.getByRole('alertdialog', { name: 'Pay again?' });
  await expect(ask).toContainText('$96.80 is on its way');
  await ask.getByRole('button', { name: 'Wait for the first' }).click();
  await expect(ask).toHaveCount(0);
  expect(sent.filter(([p]) => p === '/api/wallet/deposit')).toHaveLength(0);
});

test('the history shows what a deposit added to the balance, not what the card paid', async ({ page }) => {
  await stub(page, { rows: [tx(1, 'COMPLETED')], confirm: json({}) });
  await page.goto('/wallet/history');
  await expect(page.locator('.wallet-tx-amt')).toHaveText('+$96.80', { timeout: 20_000 });
  await page.goto('/profile/transactions');
  await expect(page.locator('.admin-stat', { hasText: 'Money in, 30 days' })).toContainText('$96.80', { timeout: 20_000 });
});

test('leaving Stripe closes that deposit, and coming back to a failed one is no success', async ({ page }) => {
  const sent = await stub(page, { rows: [], confirm: json({ newBalance: 96.8, status: 'FAILED' }) });
  await page.goto('/faq');
  await page.evaluate(() => sessionStorage.setItem('sb_deposit_session', 'cs_test_9'));
  await page.goto('/?deposit=cancel');
  await expect(page.getByText('Deposit cancelled. You were not charged.').first()).toBeVisible({ timeout: 20_000 });
  expect(sent).toContainEqual(['/api/wallet/deposit/cancel', { sessionId: 'cs_test_9' }]);
  await page.goto('/?deposit=success&session_id=cs_test_9');
  await expect(page.getByText('This deposit did not go through').first()).toBeVisible({ timeout: 20_000 });
});

test('coming back while the deposit is still open does not call it complete', async ({ page }) => {
  await stub(page, { rows: [], confirm: json({ newBalance: 96.8, status: 'PENDING' }) });
  await page.goto('/?deposit=success&session_id=cs_test_9');
  await expect(page.getByText('Your deposit is not in your balance yet').first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Deposit complete')).toHaveCount(0);
});

for (const [name, connect, title] of [
  ['not started', { live: true, hasAccount: false }, 'Set up cash-out'],
  ['half done', { live: true, hasAccount: true }, 'Finish setting up cash-out'],
  ['with Stripe', { live: true, hasAccount: true, detailsSubmitted: true }, 'Stripe is checking your details']
]) test(`cash-out setup ${name} shows before any amount is typed`, async ({ page }) => {
  await stub(page, { rows: [], confirm: json({}), connect });
  await page.goto('/wallet?connect=done');
  await expect(page.locator('.cashout-setup-title')).toHaveText(title, { timeout: 20_000 });
});
