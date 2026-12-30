// @ts-check
const { test, expect } = require('@playwright/test');

// What a dialog says must be what happened: the balance after a buy order
// buys, the money really paid, and a change whose reply was lost on the way.
// Every request is stubbed.
const json = (body, status = 200, headers = {}) => ({ status, headers, contentType: 'application/json', body: JSON.stringify(body) });
const ME = 3;
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function signedIn(page, state = { balance: 100 }) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ id: ME, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' })));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: state.balance, currency: 'USD' })));
}
const header = (page) => page.locator('.wallet-btn-amt').first();
const toast = (page, text) => page.locator('.sale-toast').filter({ hasText: text });

// ── Buy orders ────────────────────────────────────────────────
const item = { id: 7001, name: 'Order Hat', lowestPrice: 0.57, rarity: 'Standard', category: 'Hats', isListed: true };
const ask = (id, price) => ({ id, price, listingType: 'BUY_NOW', status: 'ACTIVE', sellerUserId: 9, sellerName: 'S', item });
async function orders(page, row, onWrite, asks = [ask(1, 0.57), ask(2, 0.6)]) {
  const s = { balance: 100, row: { id: 3, itemId: 7001, itemName: 'Order Hat', status: 'ACTIVE', maxPrice: 0.3, quantity: 2,
    originalQuantity: 2, spent: null, createdAt: Date.now(), updatedAt: Date.now(), ...row } };
  await signedIn(page, s);
  await page.route(/\/api\/listings\/item\/7001/, (r) => (asks ? r.fulfill(json(asks)) : r.fulfill(json({ error: 'x' }, 500))));
  await page.route(/\/api\/buy-orders$/, (r) => r.fulfill(json([s.row])));
  await page.route(/\/api\/buy-orders\/3/, (r) => onWrite(r, s));
  await page.goto('/buy-orders');
  await expect(header(page)).toHaveText('$100.00', { timeout: 20_000 });
  return s;
}

test('a resumed order that buys updates the header and says what was really paid', async ({ page }) => {
  await orders(page, { status: 'PAUSED', maxPrice: 0.9 }, (r, s) => {
    s.balance = 98.6;   // dearer than quoted: a cheap copy went meanwhile
    s.row = { ...s.row, status: 'FILLED', quantity: 0, spent: 1.4 };
    return r.fulfill(json({ ...s.row, spent: undefined, boughtNow: 2, paidNow: 1.4 }));
  });
  await page.getByRole('button', { name: 'Resume buy order for Order Hat' }).click();
  const box = page.locator('dialog.ask');
  await expect(box).toContainText('$1.17');
  await expect(box).toContainText("You pay each copy's price at that moment, never more than your max.");
  await expect(box).not.toContainText('Paid from your wallet');
  await box.getByRole('button', { name: 'Resume and buy' }).click();
  await expect(toast(page, 'bought 2 × "Order Hat" right away for $1.40')).toBeVisible();
  await expect(header(page)).toHaveText('$98.60');
});

test('a raised max that buys updates the header and says what was really paid', async ({ page }) => {
  await orders(page, {}, (r, s) => {
    s.balance = 99.55;
    s.row = { ...s.row, maxPrice: 0.5, quantity: 1, spent: 0.45 };
    return r.fulfill(json({ ...s.row, spent: undefined, boughtNow: 1, paidNow: 0.45 }));
  });
  await page.getByRole('button', { name: 'Edit buy order for Order Hat' }).click();
  await page.getByRole('textbox', { name: 'New max price per item in USD' }).fill('0.50');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(toast(page, 'bought 1 × "Order Hat" right away for $0.45; 1 still open')).toBeVisible();
  await expect(header(page)).toHaveText('$99.55');
});

test('a resume whose reply is lost is told as it went, with what it cost', async ({ page }) => {
  let sent = 0;
  await orders(page, { status: 'PAUSED', maxPrice: 0.9 }, (r, s) => {
    sent++;
    s.balance = 98.83;
    s.row = { ...s.row, status: 'FILLED', quantity: 0, spent: 1.17 };
    return r.abort('failed');
  });
  await page.getByRole('button', { name: 'Resume buy order for Order Hat' }).click();
  await page.getByRole('button', { name: 'Resume and buy' }).click();
  await expect(toast(page, 'bought 2 × "Order Hat" right away for $1.17')).toBeVisible();
  await expect(toast(page, 'Network error')).toHaveCount(0);
  await expect(header(page)).toHaveText('$98.83');
  expect(sent).toBe(1);
});

test('pausing the only active order says where it went', async ({ page }) => {
  await orders(page, {}, (r, s) => {
    s.row = { ...s.row, status: 'PAUSED' };
    return r.fulfill(json(s.row));
  });
  await page.getByRole('button', { name: 'Pause buy order for Order Hat' }).click();
  await expect(page.getByText('Your paused buy order is under Paused.')).toBeVisible();
  await page.getByRole('button', { name: 'Show paused order' }).click();
  await expect(page.getByRole('button', { name: 'Resume buy order for Order Hat' })).toBeVisible();
});

test('the new buy order form drops its red error once the price is corrected', async ({ page }) => {
  await signedIn(page);
  await page.route(/\/api\/database/, (r) => r.fulfill(json({ items: [item], total: 1 })));
  await page.route(/\/api\/listings\/item\/7001/, (r) => r.fulfill(json([ask(1, 0.57)])));
  await page.route(/\/api\/buy-orders$/, (r) => r.fulfill(json([])));
  await page.goto('/buy-orders');
  await page.getByRole('button', { name: '+ Create Buy Order' }).click({ timeout: 20_000 });
  await page.getByRole('button', { name: /^Pick Order Hat/ }).click();
  const max = page.getByRole('textbox', { name: 'Maximum price per item' });
  await max.fill('3');
  await page.getByRole('button', { name: 'Place Buy Order' }).click();
  const err = page.getByText('A copy is on sale for $0.57, so an order at $3.00 has nothing to wait for.');
  await expect(err).toBeVisible();
  await max.fill('0.40');
  await expect(err).toHaveCount(0);
});

// ── Trades ────────────────────────────────────────────────────
async function trade(page, extra = {}) {
  const now = Date.now();
  const s = { balance: 100, down: false, msgs: [], row: { id: 91, listingId: 1, itemId: 1, itemName: 'Stub Hat', buyerUserId: ME, sellerUserId: 9, price: 50, feeAmount: 1,
    state: 'PENDING_BUYER_CONFIRM', createdAt: now, updatedAt: now, unreadCount: 0, lastMessage: null, counterpartyName: 'dave', ...extra } };
  await signedIn(page, s);
  await page.route(/\/api\/trades(\?.*)?$/, (r) => (s.down ? r.abort('failed') : r.fulfill(json([s.row], 200, { 'X-Total-Count': '1' }))));
  return s;
}
async function release(page) {
  await page.goto('/profile/trades');
  await page.locator('#trade-91').getByRole('button', { name: /Confirm/ }).first().click({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Release funds' }).click();
}

test('confirming receipt with the reply lost shows the finished trade, not "Release funds" again', async ({ page }) => {
  const s = await trade(page);
  await page.route('**/api/trades/91/confirm', (r) => { s.row = { ...s.row, state: 'VERIFIED' }; return r.abort('failed'); });
  await release(page);
  await expect(toast(page, 'Receipt confirmed for "Stub Hat"')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Release funds' })).toHaveCount(0);
  await expect(page.locator('#trade-91')).toContainText('Verified');
  await expect(toast(page, 'Network error')).toHaveCount(0);
});

test('confirming receipt that never arrived says nothing changed and can be pressed again', async ({ page }) => {
  await trade(page);
  await page.route('**/api/trades/91/confirm', (r) => r.abort('failed'));
  await release(page);
  await expect(toast(page, 'the trade has not changed. You can try again.')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('button', { name: 'Release funds' })).toBeEnabled();
});

test('confirming receipt with nothing readable afterwards does not offer to release again', async ({ page }) => {
  const s = await trade(page);
  await page.route('**/api/trades/91/confirm', (r) => { s.down = true; return r.abort('failed'); });
  await release(page);
  await expect(toast(page, 'this may have gone through')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('button', { name: 'Release funds' })).toHaveCount(0);
});

/** A server that keeps what was sent under its key, as LostReplyFilter does, and loses the first reply. */
function keyed(save, net = { up: true }) {
  const kept = new Map();
  net.posts = 0;
  return async (r) => {
    const req = r.request();
    const key = req.headers()['x-request-key'];
    if (!req.headers()['x-request-check']) {
      net.posts++;
      const made = save(req.postDataJSON());
      if (key) kept.set(key, made);
      return r.abort('failed');
    }
    if (!net.up) return r.abort('failed');
    return r.fulfill(json(kept.get(key), 200, { 'X-Request-Answer': '1' }));
  };
}

test('a chat message whose reply is lost is sent once and shown', async ({ page }) => {
  const s = await trade(page);
  const net = { up: true, posts: 0 };
  const post = keyed((b) => { const m = { id: s.msgs.length + 1, tradeId: 91, senderUserId: ME, body: b.body, createdAt: Date.now() }; s.msgs.push(m); return m; }, net);
  await page.route('**/api/trades/91/messages', (r) => (r.request().method() === 'POST' ? post(r) : r.fulfill(json(s.msgs))));
  await page.goto('/profile/trades');
  await page.locator('#trade-91').getByRole('button', { name: /^Details of/ }).click({ timeout: 20_000 });
  await page.locator('#trade-91').getByRole('button', { name: /Message|Chat/ }).first().click({ timeout: 20_000 });
  const box = page.getByLabel('Message to your trade partner');
  await box.fill('is it on its way?');
  await box.press('Enter');
  await expect(page.locator('#trade-91').getByText('is it on its way?', { exact: true })).toBeVisible();
  await expect(box).toHaveValue('');
  await expect(toast(page, 'Network error')).toHaveCount(0);
  expect(net.posts).toBe(1);
});

// ── Support ───────────────────────────────────────────────────
async function support(page, net) {
  await signedIn(page);
  const tickets = [];
  const post = keyed((b) => { const t = { id: 41 + tickets.length, subject: b.subject, category: b.category, status: 'WAITING_STAFF', createdAt: Date.now(), updatedAt: Date.now() }; tickets.push(t); return t; }, net);
  await page.route(/\/api\/support\/tickets(\?.*)?$/, (r) => (r.request().method() === 'POST' ? post(r) : r.fulfill(json(tickets))));
  await page.goto('/support');
  await page.getByRole('button', { name: /New Ticket/ }).first().click({ timeout: 20_000 });
  await page.getByRole('textbox', { name: 'Ticket subject' }).fill('Where is my hat');
  await page.locator('textarea').first().fill('It never came, secret words');
  await page.getByRole('button', { name: 'Submit Ticket' }).click();
  return tickets;
}

test('a ticket whose reply is lost is reported as opened, once', async ({ page }) => {
  const net = { up: true, posts: 0 };
  const tickets = await support(page, net);
  await expect(toast(page, 'Ticket #41 opened')).toBeVisible();
  await expect(page.locator('tr[data-ticket-id="41"]')).toBeVisible();
  expect(tickets.length).toBe(1);
});

test('a ticket still in doubt is not called a failure, and the form closes when signal returns', async ({ page }) => {
  test.setTimeout(60_000);
  const net = { up: false, posts: 0 };
  await support(page, net);
  await expect(toast(page, 'your support ticket may have gone through')).toBeVisible({ timeout: 20_000 });
  await expect(toast(page, 'Could not open')).toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain('secret words');
  net.up = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(toast(page, 'Your support ticket was sent')).toBeVisible();
  await expect(page.locator('tr[data-ticket-id="41"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Submit Ticket' })).toHaveCount(0);
  expect(net.posts).toBe(1);
});

// ── Staff credits ─────────────────────────────────────────────
for (const [role, path, amount] of [['ADMIN', 'admin/users/7/credit', '3'], ['CSR', 'csr/users/7/goodwill', '3']]) {
  const name = role === 'ADMIN' ? 'wallet adjustment' : 'goodwill credit';
  const start = async (page, net) => {
    await signedIn(page);
    const who = { id: 7, displayName: 'gail', steamId64: '76561199900000999', role: 'USER', recentTx: [] };
    const s = { balance: 0 };
    await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ id: ME, displayName: 'carol', role, signedIn: true, sessionEpoch: 0 })));
    await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
    await page.route('**/api/csr/check', (r) => r.fulfill(json({ csr: true })));
    await page.route(/\/api\/admin\/users(\?.*)?$/, (r) => r.fulfill(json([{ ...who, walletBalance: s.balance }])));
    await page.route('**/api/csr/users/lookup**', (r) => r.fulfill(json({ matches: [{ ...who, balance: s.balance }] })));
    await page.route(`**/api/${path}`, keyed((b) => { s.balance += Number(b.amount); return { walletId: 1, newBalance: s.balance }; }, net));
    await page.goto(role === 'ADMIN' ? '/admin?tab=users' : '/csr?tab=lookup');
    if (role === 'CSR') {
      await page.getByLabel(/Look up a user/).fill('#7', { timeout: 20_000 });
      await page.keyboard.press('Enter');
    }
    return s;
  };
  const give = async (page, note) => {
    await page.getByRole('button', { name: /^(Adjust wallet for|Give goodwill credit to) gail/ }).click({ timeout: 20_000 });
    await page.getByLabel(/^Amount/).fill(amount);
    await page.getByLabel(/^Note/).fill(note);
    await page.getByRole('button', { name: /^Review/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Credit $3.00' }).click();
  };

  test(`a ${role} credit whose reply is lost is reported as paid, once`, async ({ page }) => {
    const net = { up: true, posts: 0 };
    const s = await start(page, net);
    await give(page, 'sorry');
    await expect(toast(page, /new balance:? \$3\.00/i)).toBeVisible({ timeout: 10_000 });
    expect([net.posts, s.balance]).toEqual([1, 3]);
  });

  test(`a ${role} credit still in doubt is not called a failure, and pressing again does not pay twice`, async ({ page }) => {
    test.setTimeout(90_000);
    const net = { up: false, posts: 0 };
    const s = await start(page, net);
    await give(page, 'secret note');
    await expect(toast(page, `your ${name} for user #7 may have gone through`)).toBeVisible({ timeout: 20_000 });
    await expect(toast(page, 'try again in a moment')).toHaveCount(0);
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain('secret note');
    net.up = true;
    // Typed anew, so the note is not the same.
    await give(page, 'other words');
    await expect(toast(page, `Your ${name} for user #7 went through: $3.00.`).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.site-root, body').first()).toContainText('$3.00');
    expect([net.posts, s.balance]).toEqual([1, 3]);
  });
}

// ── Percent box and price chips ───────────────────────────────
async function stall(page) {
  await signedIn(page);
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([{ id: 9, price: '15.00', status: 'ACTIVE', listingType: 'BUY_NOW',
    sellerUserId: ME, listedAt: Date.now(), item: { id: 5, name: 'Red Hat', category: 'Hats', lowestPrice: '15.00', steamPrice: '20.00' } }])));
  await page.goto('/me/stall');
  await page.getByRole('button', { name: /Bulk price adjust/ }).click({ timeout: 20_000 });
  return page.getByRole('textbox', { name: 'Bulk adjust percent' });
}

for (const [typed, pct] of /** @type {[string, number][]} */ ([['-5%', -5], ['-5,5', -5.5], ['+5.5 %', 5.5]])) {
  test(`bulk price adjust reads ${typed}`, async ({ page }) => {
    const box = await stall(page);
    const sent = [];
    await page.route('**/api/listings/my-stall/bulk-adjust', (r) => { sent.push(r.request().postDataJSON().percent); return r.fulfill(json({ touched: 1, skipped: 0 })); });
    await box.fill(typed);
    await page.getByRole('button', { name: `${pct > 0 ? '+' : ''}${pct}% to 1` }).click();
    await expect.poll(() => sent).toEqual([pct]);
  });
}

test('a bulk adjust whose reply is lost warns before it is applied twice', async ({ page }) => {
  const box = await stall(page);
  await page.route('**/api/listings/my-stall/bulk-adjust', (r) => r.abort('failed'));
  await box.fill('-5');
  await page.getByRole('button', { name: '-5% to 1' }).click();
  await expect(page.getByText('your prices may already have changed')).toBeVisible();
  // "$5" is still no percentage.
  await box.fill('$5');
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeDisabled();
});

test('a minimum typed over the maximum shows the range the grid uses', async ({ page }) => {
  await signedIn(page);
  await page.goto('/market?min=50&max=5');
  const low = page.getByRole('button', { name: 'Remove minimum price filter $5' });
  await expect(low).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Remove maximum price filter $50' })).toBeVisible();
  // Taking "from $5" off leaves "up to $50", not "from $50".
  await low.click();
  await expect(page).toHaveURL(/max=50/);
  await expect(page).not.toHaveURL(/min=/);
});
