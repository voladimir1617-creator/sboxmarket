// @ts-check
const { test, expect } = require('@playwright/test');
const { question, questionText } = require('./ask');

// The site's own question box (js/ask.js), which replaced the browser's
// confirm(), prompt() and alert() pop-ups. Driven through a trade cancel,
// where a wrong answer moves money.

const ME = { id: 1, steamId64: '76561190000000001', displayName: 'Tester', role: 'USER', signedIn: true };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function openTrades(page) {
  const state = { cancels: 0, me: ME };
  page.on('dialog', () => { throw new Error('a browser pop-up opened'); });
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(state.me)));
  await page.route('**/api/trades', (r) => r.fulfill(json([
    { id: 9, state: 'PENDING_SELLER_ACCEPT', itemName: 'Ask Hat', buyerUserId: 1, sellerUserId: 2, counterpartyName: 'Seller', price: 12.5, createdAt: Date.now() },
  ])));
  await page.route('**/api/trades/9/cancel', async (r) => {
    state.cancels += 1;
    await new Promise((ok) => setTimeout(ok, 300));
    await r.fulfill(json({ id: 9, state: 'CANCELLED' }));
  });
  await page.goto('/profile/trades');
  const opener = page.getByRole('button', { name: 'Cancel', exact: true });
  await expect(opener).toBeVisible({ timeout: 20_000 });
  return { state, opener };
}
// Ask through the module the page itself uses; the answer lands in window.__got.
const askFrom = (page, fn, opts) => page.evaluate(async ([name, o]) => {
  window.__got = 'waiting';
  const m = await import('/js/ask.js');
  m[name](o).then((v) => { window.__got = v; });
}, [fn, opts]);
const got = (page) => page.evaluate(() => window.__got);

test.describe('question box', () => {
  test('says what happens to the money and starts on the safe answer', async ({ page }) => {
    const { opener } = await openTrades(page);
    await opener.click();
    const box = page.getByRole('alertdialog', { name: 'Cancel your purchase of "Ask Hat"?' });
    await expect(box).toHaveAttribute('aria-modal', 'true');
    await expect(box).toHaveAccessibleDescription(/You will be refunded\..*\$12\.50/s);
    await expect(box.getByRole('button')).toHaveText(['Keep trade', 'Cancel trade', '✕']);
    await expect(box.getByRole('button', { name: 'Keep trade' })).toBeFocused();
    // Tab and Shift+Tab stay inside.
    await page.keyboard.press('Tab');
    await expect(box.getByRole('button', { name: 'Cancel trade' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(box.getByRole('button', { name: 'Close' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(box.getByRole('button', { name: 'Keep trade' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(box.getByRole('button', { name: 'Close' })).toBeFocused();
  });

  test('Escape, the backdrop and Keep trade all do nothing and hand focus back', async ({ page }) => {
    const { state, opener } = await openTrades(page);
    for (const leave of [
      () => page.keyboard.press('Escape'),
      () => page.mouse.click(12, 300),
      () => question(page).getByRole('button', { name: 'Keep trade' }).click(),
    ]) {
      await opener.click();
      await expect(question(page)).toBeVisible();
      await page.waitForTimeout(550); // not a double click with the click that opened it
      await leave();
      await expect(question(page)).toHaveCount(0);
      await expect(opener).toBeFocused();
    }
    await page.waitForTimeout(200);
    expect(state.cancels).toBe(0);
    await expect(page).toHaveURL(/\/profile\/trades/);
  });

  test('a double click opens one box and does not answer it; a double click on the answer sends one request', async ({ page }) => {
    const { state, opener } = await openTrades(page);
    await opener.dblclick();
    await expect(question(page)).toHaveCount(1);
    await page.waitForTimeout(300);
    await expect(question(page)).toBeVisible();
    expect(state.cancels).toBe(0);
    await question(page).getByRole('button', { name: 'Cancel trade' }).evaluate((b) => { b.click(); b.click(); });
    await expect(page.getByText(/Cancelled "Ask Hat"/)).toBeVisible();
    expect(state.cancels).toBe(1);
    await expect(question(page)).toHaveCount(0);
  });

  test('leaving the page or losing the account takes the question away unanswered', async ({ page }) => {
    const { state, opener } = await openTrades(page);
    await opener.click();
    await expect(question(page)).toBeVisible();
    state.me = /** @type {any} */ ({ signedIn: false });
    await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'sb_signed_out', newValue: '1' })));
    await expect(question(page)).toHaveCount(0);

    await page.goto('/market');
    await page.locator('a[href="/faq"]').first().click();
    await expect(page).toHaveURL(/\/faq/);
    await askFrom(page, 'askConfirm', { title: 'Still here?', confirmLabel: 'Yes', cancelLabel: 'No' });
    await expect(question(page)).toBeVisible();
    await page.goBack();
    await expect(question(page)).toHaveCount(0);
    expect(await got(page)).toBe(false);
    expect(state.cancels).toBe(0);
  });

  test('sits above another dialog, and Escape closes only the question', async ({ page }) => {
    await openTrades(page);
    await page.goto('/market');
    await expect(page.locator('.search-input')).toBeVisible();
    const under = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    // The page listens for ? only once it has settled.
    await expect(async () => {
      if (!await under.isVisible()) await page.keyboard.press('Shift+Slash');
      await expect(under).toBeVisible({ timeout: 700 });
    }).toPass({ timeout: 15_000 });
    await askFrom(page, 'askConfirm', { title: 'On top?', confirmLabel: 'Yes', cancelLabel: 'No' });
    expect(await questionText(page)).toBe('On top?');
    const yes = question(page).getByRole('button', { name: 'Yes' });
    expect(await yes.evaluate((b) => { const r = b.getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b; })).toBe(true);
    await page.keyboard.press('Escape');
    await expect(question(page)).toHaveCount(0);
    expect(await got(page)).toBe(false);
    await expect(under).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(under).toHaveCount(0);
  });

  test('is a bottom sheet with full-size buttons on a phone', async ({ page }) => {
    const { opener } = await openTrades(page);
    await page.setViewportSize({ width: 390, height: 844 });
    // On a phone Cancel is under the row's Details.
    await page.getByRole('button', { name: /^Details of/ }).first().click();
    await opener.click();
    await expect(question(page)).toBeVisible();
    await page.waitForTimeout(400);
    const box = /** @type {any} */ (await question(page).boundingBox());
    expect(Math.round(box.x)).toBe(0);
    expect(Math.round(box.width)).toBe(390);
    expect(Math.round(box.y + box.height)).toBe(844);
    for (const b of await question(page).getByRole('button').all()) {
      const r = /** @type {any} */ (await b.boundingBox());
      expect(r.height).toBeGreaterThanOrEqual(44);
      expect(r.x + r.width).toBeLessThanOrEqual(390);
    }
  });

  test('a text question refuses an empty required answer, then returns the text', async ({ page }) => {
    await openTrades(page);
    await askFrom(page, 'askText', { title: 'Freeze wallet?', label: 'Reason', required: true, confirmLabel: 'Freeze wallet' });
    const box = page.getByRole('dialog', { name: 'Freeze wallet?' });
    const field = box.getByRole('textbox', { name: 'Reason' });
    await expect(field).toBeFocused();
    await field.fill('   ');
    await field.press('Enter');
    await expect(box.getByRole('alert')).toHaveText('Reason is required.');
    await expect(field).toBeFocused();
    expect(await got(page)).toBe('waiting');
    await field.fill(' stolen card ');
    await field.press('Enter');
    await expect(box).toHaveCount(0);
    expect(await got(page)).toBe('stolen card');
    // Cancelled is null, not an empty answer.
    await askFrom(page, 'askText', { title: 'Freeze wallet?', label: 'Reason', confirmLabel: 'Freeze wallet' });
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(box).toHaveCount(0);
    expect(await got(page)).toBe(null);
  });

  test('a refused clipboard shows the link, selected, to copy by hand', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('denied'); } }, configurable: true });
    });
    await openTrades(page);
    await page.getByRole('button', { name: 'Copy trade #9' }).click();
    const box = page.getByRole('dialog', { name: 'Copy trade id' });
    const field = box.getByRole('textbox');
    await expect(field).toHaveValue('#9');
    expect(await field.evaluate((f) => /** @type {any} */ (f).selectionEnd - /** @type {any} */ (f).selectionStart)).toBe(2);
    await box.getByRole('button', { name: 'Copy' }).click();
    await expect(box.getByRole('button', { name: 'Copied' })).toBeVisible();
    await box.getByRole('button', { name: 'Close' }).click();
    await expect(box).toHaveCount(0);
  });

  test('staff: approving a withdrawal names the amount, and backing out pays nothing', async ({ page }) => {
    await openTrades(page);
    const posts = [];
    await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
    await page.route('**/api/admin/withdrawals**', (r) => {
      if (r.request().method() === 'GET') return r.fulfill(json([{ id: 31, amount: 40, ownerDisplayName: 'dave', status: 'PENDING', destination: 'acct_9', createdAt: Date.now() }]));
      posts.push(r.request().url() + ' ' + r.request().postData());
      return r.fulfill(json({ id: 31, status: 'COMPLETED' }));
    });
    await page.goto('/admin?tab=withdrawals');
    const approve = page.getByRole('button', { name: 'Approve', exact: true });
    await approve.click({ timeout: 20_000 });
    const box = page.getByRole('dialog', { name: 'Approve withdrawal #31?' });
    await expect(box).toHaveAccessibleDescription(/This pays out \$40\.00 to @dave\. Withdrawals cannot be reversed once approved\./);
    await box.getByRole('button', { name: 'Leave pending' }).click();
    await expect(box).toHaveCount(0);
    await page.waitForTimeout(200);
    expect(posts).toEqual([]);
    await approve.click();
    await expect(box.getByRole('textbox')).toHaveValue('acct_9');
    await box.getByRole('button', { name: 'Approve and pay out' }).click();
    await expect(page.getByText(/Approved withdrawal #31/)).toBeVisible();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatch(/withdrawals\/31\/approve.*acct_9/);
  });

  test('staff: a wallet adjustment refuses a bad amount and asks once more with the figure', async ({ page }) => {
    await openTrades(page);
    const posts = [];
    await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
    await page.route('**/api/admin/users**', (r) => {
      if (r.request().method() === 'GET') return r.fulfill(json([{ id: 5, displayName: 'dave', steamId64: '7', role: 'USER', walletBalance: 10 }]));
      posts.push(r.request().postDataJSON());
      return r.fulfill(json({ newBalance: 5 }));
    });
    await page.goto('/admin?tab=users');
    await page.getByRole('button', { name: 'Adjust wallet for dave' }).click({ timeout: 20_000 });
    const form = page.getByRole('dialog', { name: 'Adjust wallet for dave' });
    const amount = form.getByRole('textbox', { name: /^Amount/ });
    await form.getByRole('textbox', { name: /^Note/ }).fill('chargeback');
    await amount.fill('0');
    await form.getByRole('button', { name: 'Review adjustment' }).click();
    await expect(form.getByRole('alert')).toHaveText('Amount must be non-zero');
    await amount.fill('-5');
    await form.getByRole('button', { name: 'Review adjustment' }).click();
    expect(await questionText(page)).toMatch(/^DEBIT \$5\.00 USD from the wallet of dave \(#5\)\?/);
    expect(posts).toEqual([]);
    await question(page).getByRole('button', { name: 'Debit $5.00 USD' }).click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ amount: -5, note: 'chargeback' });
  });

  test('no script calls the browser pop-ups any more', async ({ page }) => {
    for (const f of ['app', 'modals', 'item-modal', 'auction-panel', 'csfloat-modals', 'staff-modals', 'nav-widgets', 'primitives', 'utils', 'help-modal', 'info-modal', 'seller-payouts', 'trade-protection']) {
      const res = await page.request.get(`/js/${f}.js`);
      expect(res.ok(), f).toBe(true);
      const code = (await res.text()).split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
      expect(code.match(/(?<![\w.$])(window\.)?(confirm|prompt|alert)\(/g), f).toBeNull();
    }
  });
});
