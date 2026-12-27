// One busy day at the staff desk: oldest first, the facts beside the ticket, buttons that name the money.
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const DAY = 86_400_000;
const now = Date.now();
const T = { id: 41, subject: 'Item never came', category: 'TRADE', status: 'WAITING_STAFF', username: 'dave', userId: 9, createdAt: now - 2 * DAY, updatedAt: now - 2 * DAY };
const question = { id: 11, author: 'USER', authorName: 'dave', body: 'Where is it?', createdAt: now - 2 * DAY };
const person = (extra) => ({ id: 9, name: 'dave', banned: false, walletBalance: 12.5, createdAt: now - 90 * DAY, trades: [], deposits: [], tickets: [], ...extra });

async function admin(page) {
  await page.addInitScript(() => localStorage.setItem('sb_cookie_consent', 'all'));
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ id: 1, signedIn: true, displayName: 'owner', role: 'ADMIN' })));
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
}
async function ticket(page, about, messages = [question]) {
  await page.route('**/api/admin/tickets/41', (r) => r.fulfill(json({ ticket: T, messages, ...about })));
}

test('tickets open on the people waiting for us and say how long', async ({ page }) => {
  await admin(page);
  const asked = [];
  await page.route('**/api/admin/tickets?**', (r) => { asked.push(new URL(r.request().url()).searchParams.get('status')); return r.fulfill(json([T])); });
  await page.goto('/admin?tab=tickets');
  await expect(page.locator('tr.db-row')).toContainText('over 24h');
  expect(asked[0]).toBe('WAITING_STAFF');
});

test('a ticket shows the trades, deposits and earlier tickets behind it, and who is reported', async ({ page }) => {
  await admin(page);
  await ticket(page, {
    about: person({
      trades: [{ id: 77, itemName: 'Wizard Hat', price: 15, state: 'PENDING_BUYER_CONFIRM', buying: true, createdAt: now - 4 * DAY, sentAt: now - 3 * DAY }],
      deposits: [{ id: 42, amount: 40, status: 'COMPLETED', createdAt: now - DAY }],
      tickets: [{ id: 30, subject: 'Older question', status: 'RESOLVED', updatedAt: now - 9 * DAY }]
    }),
    reported: person({ id: 4, name: 'gail', banned: true, banReason: 'Scam' })
  });
  await page.goto('/admin?tab=tickets&ticket=41');
  const about = page.getByRole('region', { name: 'Reported by dave (#9)' });
  await expect(about).toContainText('Wallet $12.50');
  await expect(about).toContainText('buying · $15.00');
  await expect(about).toContainText('marked sent 3d ago');
  await expect(about.getByRole('link', { name: /Open trade #77/ })).toHaveAttribute('href', '/admin?tab=trades&trade=77');
  await expect(about.getByRole('link', { name: /Open deposit #42/ })).toHaveAttribute('href', '/admin?tab=refunds&deposit=42');
  await expect(about).toContainText('Older question');
  await expect(page.getByRole('region', { name: 'Reported person: gail (#4)' })).toContainText('Banned: Scam');
});

test('a reply to a banned person does not claim a bell or an email', async ({ page }) => {
  await admin(page);
  await ticket(page, { about: person({ banned: true }) });
  await page.route('**/api/admin/tickets/41/reply', (r) => r.fulfill(json({ id: 12 })));
  await page.goto('/admin?tab=tickets&ticket=41');
  await expect(page.getByText(/get no bell or email about it/)).toBeVisible();
  const box = page.getByRole('textbox', { name: 'Staff reply' });
  await box.fill('First line');
  await box.press('Shift+Enter');
  await box.pressSequentially('Second line');
  await expect(box).toHaveValue('First line\nSecond line');
  await box.press('Enter');
  await expect(page.getByText(/They are banned, so no bell or email went out/)).toBeVisible();
});

test('closing a ticket nobody answered asks first', async ({ page }) => {
  await admin(page);
  await ticket(page, { about: person() });
  let closed = 0;
  await page.route('**/api/admin/tickets/41/close**', (r) => { closed++; return r.fulfill(json({ id: 41, status: 'RESOLVED' })); });
  await page.goto('/admin?tab=tickets&ticket=41');
  await page.getByRole('button', { name: 'Close Ticket' }).click();
  await page.getByRole('button', { name: 'Keep it open' }).click();
  expect(closed).toBe(0);
  await page.getByRole('button', { name: 'Close Ticket' }).click();
  await page.getByRole('button', { name: 'Close without answering' }).click();
  await expect.poll(() => closed).toBe(1);
});

test('disputes start at the oldest, show their times, and the last button names the money', async ({ page }) => {
  await admin(page);
  const trade = (id, age) => ({ id, itemName: 'Hat ' + id, buyerUserId: 9, sellerUserId: 4, buyerName: 'dave', sellerName: 'gail', state: 'DISPUTED', disputedBy: 'BUYER',
    price: 15, feeAmount: 0.3, createdAt: now - (age + 2) * DAY, sentAt: now - (age + 1) * DAY, updatedAt: now - age * DAY });
  await page.route('**/api/admin/trades?**', (r) => r.fulfill(json([trade(2, 1), trade(1, 5)])));
  await page.route('**/api/trades/1/messages', (r) => r.fulfill(json([])));
  await page.goto('/admin?tab=trades');
  const first = page.locator('tr.db-row').first();
  await expect(first).toContainText('Hat 1');
  await expect(first).toContainText('Sent 6d ago');
  await first.getByRole('button', { name: 'Chat' }).click();
  await expect(page.getByText(/^In dispute since /)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open seller' })).toHaveAttribute('href', '/admin?tab=users&q=%234');
  await first.getByRole('button', { name: 'Cancel and refund' }).click();
  const d = page.getByRole('dialog', { name: /Force-cancel trade #1/ });
  await expect(d.getByRole('button', { name: 'Refund buyer $15.00' })).toBeVisible();
  await d.getByRole('button', { name: 'Go back' }).click();
  await first.getByRole('button', { name: 'Release to seller' }).click();
  await expect(page.getByRole('button', { name: 'Pay seller $14.70' })).toBeVisible();
  await page.getByRole('button', { name: /Oldest first/ }).click();
  await expect(first).toContainText('Hat 2');
});
