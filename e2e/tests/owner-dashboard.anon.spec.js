// @ts-check
const { test, expect } = require('@playwright/test');

// The first admin screen tells one owner what to do now, and every figure leads somewhere.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const HOUR = 3600_000;

async function staff(page, role) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ id: 3, displayName: 'carol', role, signedIn: true, sessionEpoch: 0 })));
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: role === 'ADMIN' })));
  await page.route('**/api/csr/check', (r) => r.fulfill(json({ csr: true })));
}
const failing = () => ({ windowMs: 900000, badSignatureTotal: 0, badSignatureInWindow: 0, lastBadSignatureAt: null, permanentAckTotal: 2, permanentAckInWindow: 0, lastPermanentAckAt: Date.now() - 3 * HOUR });
const stats = () => ({
  openTickets: 5, ticketsWaiting: 2, stuckTrades: 1, fees24h: 2.5, fees7d: 6.75, fees30d: 15.05, netMargin30d: -1.2,
  steamPrices: { outOfDate: 3, listed: 39, lastAnswerAt: Date.now() - 5 * HOUR, enabled: true, blockedUntil: 0 },
  opsAlerts: { stripeWebhook: failing(), stuckEscrow: { overdueEscrowHolds: 1, missingFromBotInventory: 0 }, steamBot: { configured: true, online: false } },
});

for (const width of [1440, 390]) {
  test(`what needs action and the fee income are on the first screen at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await staff(page, 'ADMIN');
    await page.route('**/api/admin/stats', (r) => r.fulfill(json(stats())));
    await page.goto('/admin');
    const tile = (label) => page.locator('.admin-stat').filter({ has: page.getByText(label, { exact: true }) });
    await expect(tile('Open Tickets')).toContainText('2 waiting for a reply');
    await expect(tile('Payment Problems')).toContainText('2');
    await expect(tile('Payment Problems')).toContainText('3h ago');
    await expect(tile('Steam prices out of date')).toContainText('3 of 39');
    await expect(tile('Steam prices out of date')).toContainText('Last answer 5h ago');
    await expect(tile('Steam bot')).toContainText('Offline');
    await expect(tile('Fee income 24h')).toContainText('$2.50');
    await expect(tile('Fee income 30d')).toContainText('$15.05');
    for (const label of ['Open Tickets', 'Open Disputes', 'Stuck Trades', 'Payment Problems', 'Steam prices out of date', 'Fee income 24h']) await expect(tile(label)).toBeInViewport();
    // Only tickets that need an answer count as work in the tab row.
    await expect(page.getByRole('tab', { name: /^Tickets/ })).toHaveText('Tickets2');
    let asked = '';
    await page.route('**/api/admin/trades?**', (r) => { asked = new URL(r.request().url()).searchParams.get('state') || ''; return r.fulfill(json([])); });
    await tile('Stuck Trades').click();
    await expect.poll(() => asked).toBe('STUCK');
    await expect(page.getByRole('button', { name: 'Stuck', exact: true })).toHaveAttribute('aria-pressed', 'true');
  });
}

test('Health explains the bot, the deposits, lost payments and switched-off prices', async ({ page }) => {
  await staff(page, 'ADMIN');
  await page.route('**/api/admin/health', (r) => r.fulfill(json({
    opsAlerts: { stripeWebhook: failing(), stuckEscrow: { overdueEscrowHolds: 1, missingFromBotInventory: 2 }, steamBot: { configured: true, online: false, lastError: 'not logged in to Steam', lastHealthyAt: Date.now() - 2 * HOUR } },
    stripeWebhook: { lastReceivedAt: 0 }, priceSync: { enabled: false, finishedAt: 0 },
  })));
  await page.goto('/admin?tab=health');
  const card = (label) => page.locator('.health-card').filter({ has: page.getByText(label, { exact: true }) });
  await expect(card('Steam bot')).toContainText('OFFLINE');
  await expect(card('Steam bot')).toContainText('not logged in to Steam');
  await expect(card('Stuck deposits')).toContainText('1 past their Steam hold · 2 missing from the bot inventory');
  await expect(card('Stripe webhook')).toContainText('2 failed');
  await expect(page.getByText('Price updates are switched off on this server')).toBeVisible();
});

test('support: the queue leads to the waiting tickets', async ({ page }) => {
  await staff(page, 'CSR');
  await page.route('**/api/csr/stats', (r) => r.fulfill(json({ openTickets: 4, waitingStaff: 1, waitingUser: 3, oldestWaitingAgeMs: HOUR, creditCap: 25 })));
  await page.route('**/api/csr/tickets?**', (r) => r.fulfill(json([])));
  await page.goto('/csr');
  await page.getByRole('button', { name: 'Answer waiting tickets' }).click();
  await expect(page.getByRole('tab', { name: 'Tickets' })).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(/\/csr\?tab=tickets$/);
});
