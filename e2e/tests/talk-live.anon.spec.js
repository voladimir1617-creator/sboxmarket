// @ts-check
const { test, expect } = require('@playwright/test');

// Disputes, trade chat and support tickets: what each side is told, that text
// typed while a message sends is kept, and that an open thread updates itself.
// Every request is stubbed.
const json = (body, status = 200, headers = {}) => ({ status, headers, contentType: 'application/json', body: JSON.stringify(body) });
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));
const ME = 3;

async function signedIn(page, role = 'USER') {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ id: ME, displayName: 'carol', role, signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' })));
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: role === 'ADMIN' })));
  await page.route('**/api/csr/check', (r) => r.fulfill(json({ csr: role !== 'USER' })));
}

async function disputed(page, extra) {
  await signedIn(page);
  const now = Date.now();
  const row = { id: 91, listingId: 1, itemId: 1, itemName: 'Stub Hat', buyerUserId: 9, sellerUserId: ME, price: 50, feeAmount: 1,
    state: 'DISPUTED', note: 'Wrong item', disputedBy: 'BUYER', protectionStatus: null, createdAt: now, updatedAt: now,
    unreadCount: 0, lastMessage: null, counterpartyName: 'dave', ...extra };
  const msgs = [];
  await page.route(/\/api\/trades(\?.*)?$/, (r) => r.fulfill(json([row], 200, { 'X-Total-Count': '1' })));
  await page.route('**/api/trades/91/messages', async (r) => {
    if (r.request().method() !== 'POST') return r.fulfill(json(msgs));
    await later(1200);
    const m = { id: msgs.length + 1, tradeId: 91, senderUserId: ME, body: r.request().postDataJSON().body, createdAt: Date.now() };
    msgs.push(m);
    return r.fulfill(json(m));
  });
  await page.goto('/profile/trades');
  return { row: page.locator('#trade-91'), msgs };
}

test('a seller accused in a dispute reads where the money is and answers in one press', async ({ page }) => {
  const { row, msgs } = await disputed(page, {});
  await expect(row).toContainText("The buyer opened a dispute. The buyer's $50.00 stays in escrow until support decides: either you get $49.00 after the fee, or the buyer is refunded and you are not paid.");
  await expect(row).toContainText("Support can read this trade's chat, so answer there");
  await expect(row).toContainText('The buyer wrote: "Wrong item"');
  await row.getByRole('button', { name: 'Answer the dispute' }).click();
  const box = page.getByLabel('Message to your trade partner');
  await expect(box).toBeFocused();
  await expect(row.getByRole('button', { name: 'Got it' })).toHaveCount(0);
  await box.fill('I sent it on Monday');
  await box.press('Enter');
  // The box is still full while the first message is on its way.
  await box.pressSequentially(' and here is the offer link');
  await expect(row.getByText('I sent it on Monday', { exact: true })).toBeVisible();
  await expect(box).toHaveValue('and here is the offer link');
  await box.press('Enter');
  await expect(box).toHaveValue('', { timeout: 5000 });
  expect(msgs.map((m) => m.body)).toEqual(['I sent it on Monday', 'and here is the offer link']);
});

test('the buyer who opened it is told their side, also when Trade Protection has paid', async ({ page }) => {
  const { row } = await disputed(page, { buyerUserId: ME, sellerUserId: 9 });
  await expect(row).toContainText('You opened a dispute. Your $50.00 stays in escrow until support decides: it either comes back to your wallet or goes to the seller.');
  await expect(row.getByRole('button', { name: 'Add proof in the chat' })).toBeVisible();
  await page.route(/\/api\/trades(\?.*)?$/, (r) => r.fulfill(json([{ id: 91, itemName: 'Stub Hat', buyerUserId: ME, sellerUserId: 9, price: 50, feeAmount: 1, state: 'DISPUTED', disputedBy: 'BUYER', protectionStatus: 'CLAIMED', createdAt: 1, updatedAt: 1 }])));
  await page.reload();
  await expect(row).toContainText('Trade Protection has already refunded your $50.00. If support decides for the seller, that refund is taken back.');
  await expect(row).not.toContainText('stays in escrow until');
});

const user = { id: 11, author: 'USER', authorName: 'carol', body: 'It never came', createdAt: 1 };
const answer = { id: 12, author: 'STAFF', authorName: 'Ana', body: 'We are on it', createdAt: 2 };
async function ticket(page, status = 'WAITING_STAFF') {
  const T = { id: 41, subject: 'Missing hat', category: 'TRADE', status, userId: ME, username: 'carol', createdAt: 1, updatedAt: Date.now() };
  const state = { T, messages: [user] };
  await page.route('**/api/support/tickets', (r) => r.fulfill(json([state.T])));
  await page.route('**/api/support/tickets/41', (r) => r.fulfill(json({ ticket: state.T, messages: state.messages })));
  return state;
}

test('an open ticket shows a staff answer and a close without being reopened', async ({ page }) => {
  await signedIn(page);
  await page.clock.install();
  const s = await ticket(page);
  await page.goto('/support?ticket=41');
  const box = page.getByRole('textbox', { name: 'Reply to support' });
  await box.fill('half a sent');
  s.messages = [user, answer]; s.T = { ...s.T, status: 'WAITING_USER' };
  await page.clock.runFor(16_000);
  await expect(page.getByText('We are on it')).toBeVisible();
  await expect(box).toHaveValue('half a sent');
  await expect(box).toBeFocused();
  s.T = { ...s.T, status: 'RESOLVED' };
  await page.clock.runFor(16_000);
  await expect(page.getByRole('button', { name: /Reopen/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Missing hat/ })).toBeFocused();
});

test('Support says where a closed ticket is', async ({ page }) => {
  await signedIn(page);
  await ticket(page, 'RESOLVED');
  await page.goto('/support');
  await expect(page.getByText('Your closed ticket is under Resolved.')).toBeVisible();
  await page.getByRole('button', { name: 'Show closed ticket' }).click();
  await expect(page.getByRole('button', { name: /Open ticket #41/ })).toBeFocused();
});

for (const [role, api, url, label] of [['CSR', 'csr', '/csr?tab=tickets&ticket=41', 'Reply as CSR'], ['ADMIN', 'admin', '/admin?tab=tickets&ticket=41', 'Staff reply']]) {
  test(`${role}: an open ticket updates, keeps typed text and does not answer over a message just landed`, async ({ page }) => {
    await signedIn(page, role);
    await page.clock.install();
    const s = await ticket(page);
    const seen = [];
    await page.route(`**/api/${api}/tickets?**`, (r) => r.fulfill(json([s.T])));
    await page.route(`**/api/${api}/tickets/41`, (r) => r.fulfill(json({ ticket: s.T, messages: s.messages })));
    let open;
    const gate = new Promise((ok) => { open = ok; });
    await page.route(`**/api/${api}/tickets/41/reply`, async (r) => {
      const b = r.request().postDataJSON();
      seen.push(b.lastSeenMessageId);
      if (b.lastSeenMessageId < s.messages[s.messages.length - 1].id) return r.fulfill(json({ code: 'TICKET_HAS_NEW_MESSAGE', message: 'Not sent: the user sent a new message.' }, 400));
      await gate;
      s.messages = [...s.messages, { ...answer, id: 20, body: b.body }];
      return r.fulfill(json({ id: 20 }));
    });
    await page.goto(url);
    const box = page.getByRole('textbox', { name: label });
    await box.fill('Refunding you');
    s.messages = [user, { ...user, id: 13, body: 'Wait, it arrived' }];
    await page.clock.runFor(15_100);
    await expect(page.getByText('Wait, it arrived')).toBeVisible();
    await box.press('Enter');
    await expect(page.getByText(/Your reply is still in the box/)).toBeVisible();
    await expect(box).toHaveValue('Refunding you');
    await box.press('Enter');
    await expect.poll(() => seen).toEqual([11, 13]);
    await box.pressSequentially(' now');
    open();
    await expect(page.getByText(/Reply posted to ticket #41/)).toBeVisible();
    await expect(box).toHaveValue('now');
  });
}

test('the support Queue says when nobody is waiting', async ({ page }) => {
  await signedIn(page, 'CSR');
  await page.route('**/api/csr/stats', (r) => r.fulfill(json({ openTickets: 0, waitingStaff: 0, waitingUser: 0, creditCap: 50 })));
  await page.goto('/csr');
  await expect(page.getByText('No tickets waiting')).toBeVisible();
});

test('a review reply cannot be added to while it is being saved', async ({ page }) => {
  await signedIn(page);
  const review = { id: 7, rating: 2, comment: 'Slow', fromDisplayName: 'dave', createdAt: Date.now(), itemName: 'Hat' };
  await page.route(`**/api/reviews/user/${ME}`, (r) => r.fulfill(json([review])));
  await page.route('**/api/reviews/7/reply', async (r) => { await later(1000); review.sellerReply = r.request().postDataJSON().reply; return r.fulfill(json(review)); });
  await page.goto('/profile/reviews');
  await page.getByRole('button', { name: /^Reply to dave/ }).click();
  const box = page.getByLabel('Seller reply to review');
  await box.fill('Sorry about that');
  await page.getByRole('button', { name: 'Post reply' }).click();
  await expect(box).toHaveAttribute('readonly', '');
  await expect(page.getByText('Your response')).toBeVisible();
});
