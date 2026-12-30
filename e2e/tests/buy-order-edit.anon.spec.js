// @ts-check
const { test, expect } = require('@playwright/test');

// Editing or resuming a buy order can spend money at once. An order for 3 at
// $0.30 edited to 3.0 bought three copies without a word, while placing one at
// that price was refused. Both Buy Orders pages now share one list, too.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Order Tester', signedIn: true, sessionEpoch: 0,
  tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const item = { id: 7001, name: 'Order Hat', lowestPrice: 0.57, rarity: 'Standard', category: 'Hats', isListed: true };
const order = (extra = {}) => ({ id: 3, itemId: 7001, itemName: 'Order Hat', status: 'ACTIVE', maxPrice: 0.3, quantity: 3,
  originalQuantity: 3, spent: null, createdAt: Date.now(), updatedAt: Date.now(), ...extra });
const ask = (id, price, extra = {}) => ({ id, price, listingType: 'BUY_NOW', status: 'ACTIVE', sellerUserId: 9, sellerName: 'S', item, ...extra });

async function open(page, path, orders, asks) {
  const sent = [];
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route(/\/api\/listings\/item\/7001/, (r) => (asks ? r.fulfill(json(asks)) : r.fulfill(json({ error: 'x' }, 500))));
  await page.route(/\/api\/buy-orders$/, (r) => r.fulfill(json(orders)));
  await page.route(/\/api\/buy-orders\/3/, (r) => {
    sent.push(r.request().method() + ' ' + r.request().url().replace(/.*buy-orders/, '') + ' ' + (r.request().postData() || ''));
    return r.fulfill(json({ ...orders[0], status: 'ACTIVE' }));
  });
  await page.goto(path);
  return sent;
}
// The dearer copy, an auction and the buyer's own listing never count.
const ASKS = [ask(1, 0.57), ask(2, 0.6), ask(3, 9), ask(4, 0.1, { listingType: 'AUCTION' }), ask(5, 0.2, { sellerUserId: 1 })];

for (const path of ['/buy-orders', '/profile/buyorders']) {
  test(`${path}: raising the max over the floor is refused and nothing is sent`, async ({ page }) => {
    const sent = await open(page, path, [order()], ASKS);
    await page.getByRole('button', { name: 'Edit buy order for Order Hat' }).click({ timeout: 20_000 });
    // Both boxes say what they are, in words on the page.
    await expect(page.getByText('Max price per item in USD', { exact: true })).toBeVisible();
    await expect(page.locator('label', { hasText: 'Quantity' }).locator('input')).toHaveValue('3');
    const max = page.getByRole('textbox', { name: 'New max price per item in USD' });
    await max.fill('3.0');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Your max ($3.00) is at or above the cheapest copy ($0.57) — just buy now instead.').first()).toBeVisible();
    await expect(max).toHaveValue('3.0');
    expect(sent).toEqual([]);
    // Under the floor it saves, and a pasted dollar sign is read.
    await max.fill('$0.45');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toContain('"maxPrice":0.45');
  });

  test(`${path}: resuming an order that would buy says what and for how much first`, async ({ page }) => {
    const sent = await open(page, path, [order({ status: 'PAUSED', maxPrice: 0.6 })], ASKS);
    const resume = page.getByRole('button', { name: 'Resume buy order for Order Hat' });
    await resume.click({ timeout: 20_000 });
    const box = page.locator('dialog.ask');
    await expect(box).toContainText('Resume and buy 2 × "Order Hat" now?');
    await expect(box).toContainText('$1.17');
    await box.getByRole('button', { name: 'Keep paused' }).click();
    await expect(box).toHaveCount(0);
    expect(sent).toEqual([]);
    await resume.click();
    await box.getByRole('button', { name: 'Resume and buy' }).click();
    await expect.poll(() => sent.length).toBe(1);
  });

  test(`${path}: has Edit, Pause, Cancel, Cancel all and CSV`, async ({ page }) => {
    await open(page, path, [order(), order({ id: 4, itemName: 'Second Hat' })], ASKS);
    for (const name of ['Edit buy order for Second Hat', 'Pause buy order for Second Hat', 'Cancel buy order for Second Hat']) {
      await expect(page.getByRole('button', { name })).toBeVisible({ timeout: 20_000 });
    }
    await page.locator('summary', { hasText: /^More$/ }).click();
    await expect(page.getByRole('button', { name: /Cancel all active/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /CSV/ })).toBeVisible();
  });
}

test('when the market cannot be read, a higher max is asked about, naming the most it can cost', async ({ page }) => {
  const sent = await open(page, '/buy-orders', [order()], null);
  await page.getByRole('button', { name: 'Edit buy order for Order Hat' }).click({ timeout: 20_000 });
  await page.getByRole('textbox', { name: 'New max price per item in USD' }).fill('3');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const box = page.locator('dialog.ask');
  await expect(box).toContainText('$9.00');
  await box.getByRole('button', { name: 'Go back' }).click();
  expect(sent).toEqual([]);
});

test('Paid so far shows what was paid, not the max price', async ({ page }) => {
  await open(page, '/buy-orders', [order({ status: 'FILLED', maxPrice: 5, quantity: 0, spent: 3.35 }),
    order({ id: 4, maxPrice: 5, quantity: 1, originalQuantity: 2, spent: 1 })], []);
  await expect(page.getByRole('region', { name: 'Buy orders capital summary' })).toContainText('Paid so far: $4.35', { timeout: 20_000 });
});

test('typed money: dollar signs and real thousands separators are read, ambiguous text is not', async ({ page }) => {
  await open(page, '/market', [], []);
  const got = await page.evaluate(async () => {
    const u = await import('/js/utils.js');
    const read = (t) => (u.moneyInputError(t) ? 'refused' : u.parseMoneyInput(t));
    return Object.fromEntries(['$1.30', ' $ 2', 'US$12.50', '-$5', '$1,000.50', '12,345,678', '1,70', '$1,70', '5,', '.5', '1.5',
      '1,5', '1,700', '1.700', '$1,000', '1.234,56', '1,00,000.50', '0,123.45', '1 700', '$', '$$5', '€5', 'CA$5', '12abc'].map(t => [t, read(t)]));
  });
  expect(got).toEqual({ '$1.30': 1.3, ' $ 2': 2, 'US$12.50': 12.5, '-$5': -5, '$1,000.50': 1000.5, '12,345,678': 12345678, '1,70': 1.7,
    '$1,70': 1.7, '5,': 5, '.5': 0.5, '1.5': 1.5,
    '1,5': 'refused', '1,700': 'refused', '1.700': 'refused', '$1,000': 'refused', '1.234,56': 'refused', '1,00,000.50': 'refused',
    '0,123.45': 'refused', '1 700': 'refused', $: 'refused', $$5: 'refused', '€5': 'refused', CA$5: 'refused', '12abc': 'refused' });
  expect(await page.evaluate(async () => (await import('/js/utils.js')).moneyInputError('€5'))).toContain('US dollars');
});

test('every signed-in write names the account on screen, and a switched account starts the page over', async ({ page }) => {
  await open(page, '/market', [], []);
  await expect(page.locator('.user-chip')).toBeVisible({ timeout: 20_000 });
  const seen = {};
  await page.route(/\/api\/(wallet\/deposit|buy-orders\/cancel-all|buy-orders\/8|listings\/my-stall\/bulk-adjust)/, (r) => {
    seen[r.request().method() + ' ' + new URL(r.request().url()).pathname] = r.request().headers()['x-request-user'];
    return r.fulfill(json({}));
  });
  await page.evaluate(async () => {
    const a = await import('/js/api.js');
    await a.cancelAllBuyOrders(); await a.deleteBuyOrder(8); await a.updateBuyOrder(8, { maxPrice: 1, quantity: 1 });
    await fetch('/api/wallet/deposit', { method: 'POST' });
    await fetch('/api/listings/my-stall/bulk-adjust', { method: 'PUT' });
  });
  expect(Object.keys(seen)).toHaveLength(5);
  expect(new Set(Object.values(seen))).toEqual(new Set(['1']));

  await page.route('**/api/buy-orders/cancel-all', (r) => r.fulfill(json({ code: 'ACCOUNT_SWITCHED', message: 'x' }, 409)));
  const reloaded = page.waitForEvent('load');
  page.evaluate(async () => (await import('/js/api.js')).cancelAllBuyOrders()).catch(() => {});
  await reloaded;
  await expect(page.getByText(/now signed in as Order Tester/)).toBeVisible();
});
