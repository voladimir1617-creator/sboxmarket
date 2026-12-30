// @ts-check
const { test, expect } = require('@playwright/test');

// Things that wait for money say so and lead to a filled-in top-up, and the
// top-up names the buy orders that would spend it first (2026-12-28). Every
// answer about money is given here: nothing is bought on the shared server.
test.use({ viewport: { width: 390, height: 844 } });

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const order = (id, itemName, maxPrice, more = {}) => ({ id, itemId: 900 + id, itemName, category: 'Hats', rarity: 'Standard', maxPrice, quantity: 1,
  originalQuantity: 1, status: 'ACTIVE', createdAt: Date.now(), updatedAt: Date.now(), currentFloor: null, floorGap: null, queuePosition: 1, spent: null, ...more });
const amount = (page) => page.locator('.wallet-amount-input-v2');
const back = (page) => page.getByTestId('buy-return');
const waiting = (page) => page.getByTestId('waiting-orders');

/** Signed in as user 1, with the wallet and the buy orders as told by `state`. */
async function setup(page, state) {
  const me = await (await page.request.get('/api/auth/steam/me')).json();
  const real = await (await page.request.get('/api/wallet')).json();
  const rows = await (await page.request.get('/api/listings?sort=price_asc')).json();
  await page.route(/\/api\/wallet$/, (r) => r.fulfill(json({ ...real, depositsClosed: null, bidsAmount: 0, bidsOverBalance: 0, claimHoldCount: 0, disputeHoldCount: 0, balance: state.balance })));
  await page.route(/\/api\/buy-orders$/, (r) => r.fulfill(json(state.orders || [])));
  await page.route(/\/api\/buy-orders\/\d+\/pause$/, (r) => {
    const id = Number(r.request().url().match(/(\d+)\/pause/)?.[1]);
    const o = state.orders.find((x) => x.id === id);
    o.status = 'PAUSED';
    return r.fulfill(json({ id, status: 'PAUSED' }));
  });
  return { me, rows };
}

test('the top-up page says that orders would spend the money first, and leads to where they are paused', async ({ page }) => {
  await page.clock.install();
  const state = { balance: 0, orders: [order(1, 'Gold Earrings', 0.39, { currentFloor: 0.39, floorGap: 0 }), order(2, 'Old Boots', 9), order(3, 'Sold Cap', 4, { status: 'FILLED' })] };
  const { me } = await setup(page, state);
  await page.addInitScript((uid) => {
    if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1');
      sessionStorage.setItem('sb_buy_return', JSON.stringify({ href: '/item/4', label: 'Bandana Mask', price: 1.31, uid, at: Date.now() })); }
  }, me.id);
  await page.goto('/wallet');
  await expect(amount(page)).toHaveValue('1.31');
  await expect(waiting(page)).toHaveText('2 buy orders can use this money first. Gold Earrings is on sale for $0.39 now.Review');
  // It stands with the pay button, under the amount: nothing above it moves when it comes.
  const y = async (l) => (await l.boundingBox())?.y || 0;
  expect(await y(waiting(page))).toBeGreaterThan(await y(amount(page)));
  expect(await y(waiting(page))).toBeLessThan(await y(page.locator('.wallet-submit')));
  await waiting(page).getByRole('link', { name: 'Review' }).click();
  await expect(page).toHaveURL(/\/buy-orders$/);
  await page.locator('.buyorder-row').filter({ hasText: 'Old Boots' }).getByRole('button', { name: /Pause/ }).click();
  await expect.poll(() => state.orders[1].status).toBe('PAUSED');
  await page.goto('/wallet');
  await expect(waiting(page)).toContainText('1 buy order can use this money first.');

  // The money lands, and the order takes some of it while the page is open.
  state.balance = 1.31;
  await page.evaluate(() => window.dispatchEvent(new Event('sb:wallet-changed')));
  await expect(back(page)).toContainText('You now have enough for Bandana Mask. It has not been bought yet.');
  state.balance = 0.92;
  state.orders[0].status = 'FILLED';
  await page.clock.runFor(16_000);
  await expect(page.locator('.wallet-hero-balance')).toContainText('$0.92');
  await expect(back(page)).toContainText('$0.39 more is needed for Bandana Mask');
  await expect(waiting(page)).toHaveCount(0);
});

for (const path of ['/buy-orders', '/profile/buyorders']) {
  test(`an order without money says what is missing and leads to it (${path})`, async ({ page }) => {
    const state = { balance: 0, orders: [order(1, 'Halloween Hoodie', 13.5)] };
    await setup(page, state);
    await page.goto(path);
    const row = page.locator('.buyorder-row.active');
    await expect(row).toContainText('Waiting for money: add $13.50');
    await expect(row).toContainText('Needs money');
    await expect(row).not.toContainText('in queue');
    await row.getByRole('link', { name: 'add $13.50' }).click();
    await expect(page).toHaveURL(/\/wallet$/);
    await expect(amount(page)).toHaveValue('13.50');
    await expect(back(page)).toContainText('$13.50 more is needed for your buy order for Halloween Hoodie');
    await expect(waiting(page)).toHaveCount(0);
    // It buys by itself, so once it has, no more money is asked for.
    state.balance = 13.5;
    await page.evaluate(() => window.dispatchEvent(new Event('sb:wallet-changed')));
    await expect(back(page)).toContainText('It buys by itself');
    state.balance = 0.1;
    state.orders[0].status = 'FILLED';
    await page.evaluate(() => window.dispatchEvent(new Event('sb:wallet-changed')));
    await expect(back(page)).toHaveCount(0);
  });
}

test('an order with part of the money says how far it reaches, and one with all of it keeps its place', async ({ page }) => {
  await setup(page, { balance: 5, orders: [order(1, 'Halloween Hoodie', 13.5), order(2, 'Old Boots', 5)] });
  await page.goto('/buy-orders');
  const row = (name) => page.locator('.buyorder-row').filter({ hasText: name });
  await expect(row('Halloween Hoodie')).toContainText('Your balance only covers copies up to $5.00: add $8.50');
  await expect(row('Old Boots')).toContainText('#1 in queue');
});

test('an offer from an empty wallet asks for the money in the message and on the row', async ({ page }) => {
  const { me, rows } = await setup(page, { balance: 0 });
  const l = rows.find((r) => r.listingType === 'BUY_NOW' && r.sellerUserId && r.sellerUserId !== me.id && Number(r.price) > 3);
  /** @type {any[]} */
  const offers = [];
  await page.route(/\/api\/offers$/, (r) => {
    const amt = Number(r.request().postDataJSON().amount);
    offers.push({ id: 991, listingId: l.id, itemId: l.item.id, itemName: 'Stub Hat', amount: amt, askingPrice: Number(l.price), status: 'PENDING', author: 'USER',
      buyerUserId: me.id, buyerName: 'me', sellerUserId: 2, sellerName: 'sam', createdAt: Date.now(), expiresAt: Date.now() + 7 * 86400_000 });
    return r.fulfill(json(offers[0]));
  });
  await page.route(/\/api\/offers\/incoming/, (r) => r.fulfill(json([])));
  await page.route(/\/api\/offers\/outgoing/, (r) => r.fulfill(json(offers)));
  await page.goto(`/item/${l.item.id}?listing=${l.id}`);
  await page.getByRole('button', { name: /make an? offer/i }).first().click();
  await page.getByRole('button', { name: /10%/ }).first().click();
  await page.getByRole('button', { name: /^(Send|Submit).*offer/i }).first().click();
  const toast = page.locator('.sale-toast');
  await expect(toast).toContainText(/Offered \$[\d.]+ on "Stub Hat".*Add \$[\d.]+ before the seller answers, or the offer lapses\./);
  await toast.getByRole('link', { name: 'Add money' }).click();
  await expect(amount(page)).toHaveValue(offers[0].amount.toFixed(2));
  await expect(back(page)).toContainText('more is needed for your offer on Stub Hat');
  for (const path of ['/offers/outgoing', '/profile/offers?view=outgoing']) {
    await page.goto(path);
    await expect(page.getByTestId('offer-money')).toHaveText(`Add $${offers[0].amount.toFixed(2)} before the seller answers, or the offer lapses.`);
  }
  await page.getByTestId('offer-money').getByRole('link').click();
  await expect(amount(page)).toHaveValue(offers[0].amount.toFixed(2));
});

test('Deposit under a bid hands over the amount and the way back', async ({ page }) => {
  const { me, rows } = await setup(page, { balance: 2 });
  const l = rows.find((r) => r.listingType === 'AUCTION' && r.sellerUserId !== me.id && Number(r.currentBid || r.price) < 5 && !r.buyNowPrice);
  await page.goto(`/item/${l.item.id}?listing=${l.id}`);
  await page.getByLabel(/bid amount/i).first().fill('55');
  await page.getByRole('link', { name: /^Deposit \$/ }).click();
  await expect(page).toHaveURL(/\/wallet$/);
  await expect(amount(page)).not.toHaveValue('');
  await expect(back(page)).toContainText(`more is needed for your bid on ${l.item.name}`);
  await back(page).getByRole('link', { name: /^Back to your bid/ }).click();
  await expect(page).toHaveURL(new RegExp(`/item/${l.item.id}\\?listing=${l.id}$`));
});

test('My Stall says the offer is sent only when it was, and links a refused trade URL', async ({ page }) => {
  const { me, rows } = await setup(page, { balance: 0 });
  const held = (id, name, escrow) => ({ listing: { ...rows[0], id, sellerUserId: me.id, status: 'PENDING_ESCROW', item: { ...rows[0].item, name } },
    escrow: { custodyState: 'PENDING_DEPOSIT', offerSent: false, message: 'Our bot is on it.', ...escrow } });
  await page.route(/\/api\/listings\/my-stall\/pending-escrow/, (r) => r.fulfill(json([
    held(9001, 'Still Waiting', { tradeUrlRefused: true, message: 'Steam did not accept your trade URL, so no trade offer was sent.' }),
    held(9002, 'Already Out', { offerSent: true })])));
  await page.goto('/me/stall');
  const row = (name) => page.locator('.stall-held-row').filter({ hasText: name });
  await expect(row('Still Waiting')).toContainText('Sending offer');
  await expect(row('Still Waiting')).not.toContainText('Offer sent');
  await expect(row('Still Waiting').getByRole('link', { name: 'Change your trade URL' })).toHaveAttribute('href', '/profile?set=new-trade-url');
  await expect(row('Already Out')).toContainText('Offer sent');
  await expect(row('Already Out').getByRole('link', { name: 'Change your trade URL' })).toHaveCount(0);
  await row('Still Waiting').getByRole('link', { name: 'Change your trade URL' }).click();
  await expect(page.locator('#profile-trade-url-input')).toBeFocused();
});
