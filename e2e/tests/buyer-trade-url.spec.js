// @ts-check
const { test, expect } = require('@playwright/test');

// A first purchase or offer without a Steam trade URL is finished where it was
// started, and the figures asked for are the ones charged (2026-12-27). Every
// answer about money is given here: nothing is bought on the shared server.
test.use({ viewport: { width: 390, height: 844 } });
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const GOOD = 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=AbCdEf12';

/** A person's listing, an account with no trade URL, and a wallet as told. `calls` holds what was sent, in order. */
async function setup(page, { balance = 40, house = false, price = 4 } = {}) {
  const me = { ...await (await page.request.get('/api/auth/steam/me')).json(), tradeUrl: null };
  const real = await (await page.request.get('/api/wallet')).json();
  const item = { id: 737373, name: 'Trade Url Hat', category: 'Hats', rarity: 'Standard', lowestPrice: price };
  const l = { id: 9911, listingType: 'BUY_NOW', status: 'ACTIVE', price, sellerUserId: house ? null : 999,
    sellerName: house ? 'SkinBox' : 'StubSeller', listedAt: Date.now(), item };
  const calls = [];
  const rec = (r, ...x) => calls.push([new URL(r.request().url()).pathname, ...x]);
  await page.route(/\/api\/auth\/steam\/me$/, (r) => r.fulfill(json(me)));
  await page.route(/\/api\/wallet$/, (r) => r.fulfill(json({ ...real, depositsClosed: null, claimHoldCount: 0, disputeHoldCount: 0, balance, bidsAmount: 0 })));
  await page.route(/\/api\/profile\/trade-url$/, (r) => {
    const { tradeUrl } = r.request().postDataJSON();
    rec(r, tradeUrl);
    if (tradeUrl !== GOOD) return r.fulfill(json({ code: 'INVALID', message: 'That trade URL belongs to a different Steam account.' }, 400));
    me.tradeUrl = tradeUrl;
    return r.fulfill(json({ tradeUrl }));
  });
  await page.route('**/api/listings/item/737373*', (r) => r.fulfill(json([l])));
  await page.route(/\/api\/items\/737373$/, (r) => r.fulfill(json(item)));
  await page.route(/\/api\/cart$/, (r) => r.fulfill(json(r.request().method() === 'GET' ? [l.id] : {})));
  await page.route(/\/api\/listings\/check-active$/, (r) => r.fulfill(json([{ id: l.id, active: true, price }])));
  await page.route(/\/api\/cart\/checkout$/, (r) => { rec(r); return r.fulfill(json({ successful: 1, failed: 0, results: [{ listingId: l.id, status: 'OK' }] })); });
  await page.route(/\/api\/offers$/, (r) => { if (r.request().method() !== 'POST') return r.fallback(); rec(r); return r.fulfill(json({ id: 1, status: 'PENDING', amount: 3 })); });
  await page.route(/\/api\/listings\/9911\/buy$/, (r) => { rec(r); return r.fulfill(json({ code: 'LISTING_NOT_AVAILABLE', message: 'gone' }, 400)); });
  await page.addInitScript((c) => { localStorage.setItem('sb_cart', JSON.stringify(c)); localStorage.setItem('sb_cart_synced:1', '1'); },
    [{ id: l.id, itemId: item.id, name: item.name, price: String(price), thumb: null, sellerUserId: l.sellerUserId, sellerName: l.sellerName }]);
  return { calls };
}

test('the cart asks for a missing trade URL in its confirm, and charges nothing until it is accepted', async ({ page }) => {
  const { calls } = await setup(page);
  await page.goto('/cart');
  await page.locator('.cart-pay').click();
  const dialog = page.getByRole('dialog', { name: 'Confirm purchase' });
  const pay = dialog.getByRole('button', { name: 'Save trade URL & buy · $4.00' });
  await expect(pay).toBeDisabled();
  await dialog.getByLabel('Where should your items be sent?').fill('https://steamcommunity.com/tradeoffer/new/?partner=2&token=x');
  await pay.click();
  const why = dialog.getByRole('alert');
  await expect(why).toContainText('belongs to a different Steam account');
  // Above the buttons, not under them.
  await expect.poll(async () => (await why.boundingBox()).y + (await why.boundingBox()).height).toBeLessThanOrEqual((await pay.boundingBox()).y);
  expect(calls.map((c) => c[0])).toEqual(['/api/profile/trade-url']);
  await dialog.getByLabel('Where should your items be sent?').fill(GOOD);
  await pay.click();
  await expect(page.locator('.sale-toast')).toContainText('Bought 1 item');
  expect(calls.map((c) => c[0])).toEqual(['/api/profile/trade-url', '/api/profile/trade-url', '/api/cart/checkout']);
});

test('an offer asks for a missing trade URL in place and keeps the typed amount', async ({ page }) => {
  const { calls } = await setup(page);
  await page.goto('/item/737373');
  await page.locator('.item-rail-actions-bargain').first().click();
  const drawer = page.getByRole('dialog', { name: 'Make an offer' });
  const amount = drawer.getByRole('textbox', { name: 'Offer amount in USD' });
  await amount.fill('3');
  const send = drawer.getByRole('button', { name: 'Save trade URL & send offer' });
  await expect(send).toBeDisabled();
  await expect(drawer.getByTestId('offer-why-disabled')).toHaveText('Paste your Steam trade URL above.');
  await drawer.getByLabel('Where should the item be sent?').fill('https://steamcommunity.com/tradeoffer/new/?partner=2&token=x');
  await send.click();
  await expect(drawer.getByRole('alert')).toContainText('belongs to a different Steam account');
  await expect(amount).toHaveValue('3');
  await drawer.getByLabel('Where should the item be sent?').fill(GOOD);
  await send.click();
  await expect(drawer).toHaveCount(0);
  expect(calls.map((c) => c[0])).toEqual(['/api/profile/trade-url', '/api/profile/trade-url', '/api/offers']);
});

test('an offer on a copy SkinBox holds needs no trade URL', async ({ page }) => {
  const { calls } = await setup(page, { house: true });
  await page.goto('/item/737373');
  await page.locator('.item-rail-actions-bargain').first().click();
  const drawer = page.getByRole('dialog', { name: 'Make an offer' });
  await drawer.getByRole('textbox', { name: 'Offer amount in USD' }).fill('3');
  await drawer.getByRole('button', { name: 'Send Offer' }).click();
  await expect(drawer).toHaveCount(0);
  expect(calls.map((c) => c[0])).toEqual(['/api/offers']);
});

test('a few cents short: the button names the deposit it leads to, and why it is more', async ({ page }) => {
  const { calls } = await setup(page, { balance: 3.95 });
  await page.goto('/item/737373');
  await page.locator('.item-rail-actions-buy').first().click();
  const dialog = page.getByRole('dialog', { name: 'Confirm purchase' });
  await expect(dialog.getByTestId('buy-confirm-short')).toContainText('$0.05 is missing. The smallest deposit is $1.00. $0.95 is left to spend after this purchase.');
  // The trade URL is asked for before the money, not after it.
  await expect(dialog.getByRole('button', { name: 'Save trade URL & add $1.00' })).toBeDisabled();
  await expect(dialog.getByLabel('Where should the item be sent?')).toBeVisible();
  await page.goto('/cart');
  await page.locator('.cart-pay').click();
  await expect(dialog).toContainText('$0.05 is missing. The smallest deposit is $1.00.');
  const add = dialog.getByRole('button', { name: 'Save trade URL & add $1.00' });
  await dialog.getByLabel('Where should your items be sent?').fill('https://steamcommunity.com/tradeoffer/new/?partner=2&token=x');
  await add.click();
  await expect(dialog.getByRole('alert')).toContainText('belongs to a different Steam account');
  await expect(page).toHaveURL(/\/cart$/);
  await dialog.getByLabel('Where should your items be sent?').fill(GOOD);
  await add.click();
  await expect(page.locator('.wallet-amount-input-v2')).toHaveValue('1.00');
  expect(calls.map((c) => c[0])).toEqual(['/api/profile/trade-url', '/api/profile/trade-url']);
});

test('one copy: the trade URL is saved on the way to the top-up, and the confirm that opens again has it', async ({ page }) => {
  const { calls } = await setup(page, { balance: 0 });
  await page.goto('/item/737373');
  await page.locator('.item-rail-actions-buy').first().click();
  const dialog = page.getByRole('dialog', { name: 'Confirm purchase' });
  await dialog.getByLabel('Where should the item be sent?').fill(GOOD);
  await dialog.getByRole('button', { name: 'Save trade URL & add $4.00' }).click();
  await expect(page.locator('.wallet-amount-input-v2')).toHaveValue('4.00');
  await page.unroute(/\/api\/wallet$/);
  const real = await (await page.request.get('/api/wallet')).json();
  await page.route(/\/api\/wallet$/, (r) => r.fulfill(json({ ...real, depositsClosed: null, balance: 4, bidsAmount: 0 })));
  await page.evaluate(() => window.dispatchEvent(new Event('sb:wallet-changed')));
  await page.getByRole('link', { name: 'Go back and finish buying' }).click();
  await expect(dialog.getByRole('button', { name: 'Confirm purchase · $4.00' })).toBeEnabled();
  await expect(dialog.getByTestId('buy-confirm-tradeurl')).toHaveCount(0);
  expect(calls.map((c) => c[0])).toEqual(['/api/profile/trade-url']);
});

test('an item sold in between says that nothing was charged', async ({ page }) => {
  const { calls } = await setup(page);
  await page.goto('/item/737373');
  await page.locator('.item-rail-actions-buy').first().click();
  const dialog = page.getByRole('dialog', { name: 'Confirm purchase' });
  await dialog.getByLabel('Where should the item be sent?').fill(GOOD);
  await dialog.getByRole('button', { name: /^Save trade URL & buy/ }).click();
  await expect(page.locator('.sale-toast')).toContainText('Someone else just bought this listing, or it was removed. You were not charged.');
  expect(calls.length).toBe(2);
});
