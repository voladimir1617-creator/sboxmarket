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
  ownStock24h: 10, earned24h: 12.5, earned30d: 25.05, earnedTotal: 99.5,
  earnedByDay: [{ day: Date.UTC(2026, 11, 27), saleFees: 2, protection: 0.5, ownStock: 10, earned: 12.5 }, { day: Date.UTC(2026, 11, 26), saleFees: 0, protection: 0, ownStock: 0, earned: 0 }],
  totalEscrow: 300, heldInTrades: 45, heldTrades: 1, pendingWithdrawalsAmount: 20, owedTotal: 365, moneyOnHand: 400, leftAfterOwed: 35,
  steamPrices: { outOfDate: 3, listed: 39, lastAnswerAt: Date.now() - 5 * HOUR, enabled: true, blockedUntil: 0 },
  opsAlerts: { stripeWebhook: failing(), stuckEscrow: { overdueEscrowHolds: 1, missingFromBotInventory: 0 }, steamBot: { configured: true, online: false } },
});

for (const width of [1440, 390]) {
  test(`what needs action and what was earned are on the first screen at ${width}`, async ({ page }) => {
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
    await expect(tile('Earned 24h')).toContainText('$12.50');
    await expect(tile('Earned 24h')).toContainText('Fees $2.50 · own stock sold $10.00');
    await expect(tile('Earned 30d')).toContainText('$25.05');
    await expect(tile('Earned in total')).toContainText('$99.50');
    for (const label of ['Open Tickets', 'Open Disputes', 'Stuck Trades', 'Payment Problems', 'Steam prices out of date', 'Earned 24h']) await expect(tile(label)).toBeInViewport();
    // Only tickets that need an answer count as work in the tab row.
    await expect(page.getByRole('tab', { name: /^Tickets/ })).toHaveText('Tickets2');
    let asked = '';
    await page.route('**/api/admin/trades?**', (r) => { asked = new URL(r.request().url()).searchParams.get('state') || ''; return r.fulfill(json([])); });
    await tile('Stuck Trades').click();
    await expect.poll(() => asked).toBe('STUCK');
    await expect(page.getByRole('button', { name: 'Stuck', exact: true })).toHaveAttribute('aria-pressed', 'true');
  });
}

for (const width of [1440, 390]) {
  test(`what is owed to users, what is left and each day are shown at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await staff(page, 'ADMIN');
    await page.route('**/api/admin/stats', (r) => r.fulfill(json(stats())));
    await page.goto('/admin');
    const owed = page.locator('.staff-group').filter({ has: page.getByRole('heading', { name: 'What SkinBox owes users' }) });
    const tile = (label) => owed.locator('.admin-stat').filter({ has: page.getByText(label, { exact: true }) });
    await expect(tile('In user wallets')).toContainText('$300.00');
    await expect(tile('Held for open trades')).toContainText('$45.00');
    await expect(tile('Held for open trades')).toContainText('1 trade not finished');
    await expect(tile('Withdrawals to pay')).toContainText('$20.00');
    await expect(tile('Owed in total')).toContainText('$365.00');
    await expect(tile('Money on hand')).toContainText('$400.00');
    await expect(tile('Left after paying everyone')).toContainText('$35.00');
    const day = page.getByRole('row').filter({ hasText: 'Dec 27' });
    await expect(day).toContainText('(so far)');
    await expect(day.locator('[data-label="Earned"]')).toHaveText('$12.50');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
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

for (const on of [true, false]) {
  test(`the simulator tab is ${on ? 'there where the server lets it run' : 'left out on the real site, by link too'}`, async ({ page }) => {
    await staff(page, 'ADMIN');
    await page.route('**/api/admin/stats', (r) => r.fulfill(json({ ...stats(), simulator: on })));
    await page.goto('/admin?tab=simulator');
    await expect(page.getByRole('tab', { name: /^Tickets/ })).toHaveText('Tickets2');
    await expect(page.getByRole('tab', { name: 'Simulator' })).toHaveCount(on ? 1 : 0);
    await expect(page.getByRole('tab', { name: on ? 'Simulator' : 'Dashboard' })).toHaveAttribute('aria-selected', 'true');
  });
}

test('on PostgreSQL the Health page says who makes the backups, with no false alarm', async ({ page }) => {
  await staff(page, 'ADMIN');
  await page.route('**/api/admin/health', (r) => r.fulfill(json({ backup: { applies: false, state: 'stale', reason: 'no-status-file' } })));
  await page.goto('/admin?tab=health');
  const card = page.locator('.health-card').filter({ hasText: 'Backups are made by your database host' });
  await expect(card).toContainText('Not checked here');
  await expect(page.getByText(/STALE|H2 backup/)).toHaveCount(0);
});
