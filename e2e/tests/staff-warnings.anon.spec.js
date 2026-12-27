// @ts-check
const { test, expect } = require('@playwright/test');

// Staff screens say what a costly step will do before it is pressed.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const HOUR = 3600_000;

async function staff(page, role) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ id: 3, displayName: 'carol', role, signedIn: true, sessionEpoch: 0 })));
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: role === 'ADMIN' })));
  await page.route('**/api/csr/check', (r) => r.fulfill(json({ csr: true })));
}
const trade = (id, extra) => ({ id, itemName: 'Hat ' + id, buyerUserId: 4, sellerUserId: 5, price: 10, feeAmount: 0.2, updatedAt: Date.now(), ...extra });

test('Release says the seller has not sent; a sent trade does not', async ({ page }) => {
  await staff(page, 'ADMIN');
  await page.route('**/api/admin/trades?**', (r) => r.fulfill(json([
    trade(1, { state: 'PENDING_SELLER_ACCEPT' }), trade(2, { state: 'PENDING_BUYER_CONFIRM', sentAt: Date.now() - 3 * HOUR }), trade(3, { state: 'DISPUTED' })])));
  await page.goto('/admin?tab=trades&state=ALL');
  const row = (n) => page.locator('tr.db-row').filter({ hasText: 'Hat ' + n });
  const drawer = page.locator('.reason-drawer');
  await row(1).getByRole('button', { name: 'Release' }).click();
  await expect(drawer).toContainText('has not accepted this sale and has not sent the item');
  await expect(drawer).toContainText('the buyer gets no refund');
  await expect(drawer.getByRole('button', { name: 'Pay seller, item not sent' })).toBeVisible();
  await row(2).getByRole('button', { name: 'Release' }).click();
  await expect(drawer).toContainText('marked the item sent');
  await expect(drawer).not.toContainText('gets no refund');
  await row(3).getByRole('button', { name: 'Release' }).click();
  await expect(drawer).toContainText('never marked the item sent');
});

test('the refund form shows the deposit and offers only what is left', async ({ page }) => {
  await staff(page, 'ADMIN');
  await page.route('**/api/admin/deposits/42', (r) => r.fulfill(json({ id: 42, type: 'DEPOSIT', status: 'COMPLETED', amount: 100, refunded: 25, remaining: 75, createdAt: Date.now(), userId: 9, userName: 'dave', walletBalance: 60 })));
  let sent = null;
  await page.route('**/api/admin/deposits/42/refund', (r) => { sent = r.request().postDataJSON(); return r.fulfill(json({ refundId: 1, stripeRefund: 'dev', newBalance: 0 })); });
  await page.goto('/admin?tab=refunds&deposit=42');
  const panel = page.getByRole('tabpanel');
  await expect(panel).toContainText('$75.00 USD left to refund');
  await expect(panel).toContainText('$15.00 USD of this refund could not be taken back');
  await expect(page.getByLabel('Refund amount')).toHaveValue('75.00');
  await page.getByLabel('Refund amount').fill('');
  await page.getByRole('button', { name: 'Process Refund' }).click();
  await page.locator('dialog.ask .ask-confirm').click();
  await expect.poll(() => sent).toEqual({ amount: 75, seenRemaining: 75 });
});

test('closing over a new message shows it and leaves the ticket open; the wait label is true', async ({ page }) => {
  await staff(page, 'CSR');
  const T = { id: 5, subject: 'Help me', category: 'OTHER', status: 'WAITING_STAFF', userId: 4, username: 'erin', updatedAt: Date.now() - 3 * HOUR };
  const msgs = [{ id: 11, author: 'USER', authorName: 'erin', body: 'first', createdAt: 1 }];
  await page.route('**/api/csr/tickets?**', (r) => r.fulfill(json([T, { ...T, id: 6, subject: 'Older', updatedAt: Date.now() - 30 * HOUR }])));
  await page.route('**/api/csr/tickets/5', (r) => r.fulfill(json({ ticket: T, messages: msgs })));
  await page.route('**/api/csr/tickets/5/close**', (r) => {
    const seen = Number(new URL(r.request().url()).searchParams.get('lastSeenMessageId'));
    if (seen >= msgs[msgs.length - 1].id) { T.status = 'RESOLVED'; return r.fulfill(json({ id: 5, status: 'RESOLVED' })); }
    return r.fulfill(json({ code: 'TICKET_HAS_NEW_MESSAGE', message: 'Not closed: the user sent a new message since you opened this ticket.' }, 400));
  });
  await page.goto('/csr?tab=tickets');
  await expect(page.locator('tr.db-row').filter({ hasText: 'Help me' })).toContainText('over 2h');
  await expect(page.locator('tr.db-row').filter({ hasText: 'Older' })).toContainText('over 24h');
  await page.getByRole('button', { name: /Open ticket #5/ }).click();
  msgs.push({ id: 12, author: 'USER', authorName: 'erin', body: 'wait, one more thing', createdAt: 2 });
  const close = page.getByRole('button', { name: 'Close', exact: true });
  // Nobody has answered yet, so closing asks first.
  const sure = page.getByRole('button', { name: 'Close without answering' });
  await close.click();
  await sure.click();
  await expect(page.getByText('wait, one more thing')).toBeVisible();
  await expect(close).toBeEnabled();
  await close.click();
  await sure.click();
  await expect(close).toHaveCount(0);
});

test('an audit row links to its trade and its user', async ({ page }) => {
  await staff(page, 'ADMIN');
  await page.route('**/api/admin/audit?**', (r) => r.fulfill(json([
    { id: 1, eventType: 'TRADE_FORCE_RELEASED', resourceId: 77, subjectUserId: 5, subjectName: 'dave', summary: 'Force-released: ok', createdAt: Date.now() },
    { id: 2, eventType: 'TRADE_MESSAGE_DELETED', resourceId: 900, summary: 'Redacted message in trade 78', createdAt: Date.now() }])));
  await page.route('**/api/admin/trades?**', (r) => r.fulfill(json(new URL(r.request().url()).searchParams.get('id') === '77' ? [trade(77, { state: 'VERIFIED' })] : [])));
  await page.goto('/admin?tab=audit');
  await expect(page.getByRole('link', { name: 'Trade #78' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'dave' })).toHaveAttribute('href', '/admin?tab=users&q=%235');
  await page.getByRole('link', { name: 'Trade #77' }).click();
  await expect(page.locator('tr.db-row')).toHaveCount(1);
  await expect(page.locator('tr.db-row')).toContainText('Hat 77');
});
