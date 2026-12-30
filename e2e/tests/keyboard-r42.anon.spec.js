// @ts-check
// Without a mouse: focus stays in the page after an action or a page change,
// a refused bid is read out, and a field's edge can be seen.
const { test, expect } = require('@playwright/test');
const { answer } = require('./ask');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true,
  email: 'me@example.com', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function signedIn(page) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ loggedIn: true, balance: 50 })));
}
const press = async (locator, key = 'Enter') => { await locator.focus(); await locator.press(key); };

const row = (id) => ({ id, price: 10, status: 'ACTIVE', listingType: 'BUY_NOW', sellerUserId: 1, listedAt: Date.now(),
  item: { id: 1000 + id, name: 'Skin ' + id, category: 'Hats', lowestPrice: 10 } });

test('picking every listing, then changing their prices, keeps focus on the stall', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([1, 2, 3, 4].map(row))));
  await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([])));
  await page.route('**/api/listings/my-stall/bulk-adjust', (r) => r.fulfill(json({ touched: 4, skipped: 0 })));
  await page.goto('/me/stall');
  await press(page.getByTestId('stall-select-all'));
  const change = page.getByRole('button', { name: 'Change prices' });
  await expect(change).toBeFocused();
  await expect(page.getByRole('status').filter({ hasText: /^4 selected$/ })).toHaveCount(1);
  await change.press('Enter');
  await press(page.getByRole('button', { name: '+5%', exact: true }));
  await press(page.getByRole('button', { name: '+5% to 4' }));
  await expect(page.getByTestId('stall-bulk-bar')).toHaveCount(0);
  await expect(page.locator('#mystall-tab-active')).toBeFocused();
});

for (const [name, path] of [['the Offers page', '/offers'], ['the profile Offers tab', '/profile?tab=offers']]) {
  test(`answering an offer on ${name} keeps focus in the list`, async ({ page }) => {
    await signedIn(page);
    let status = 'PENDING', refuse = true;
    await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([{ id: 41, listingId: 9, itemId: 5, itemName: 'Red Hat',
      amount: '80.00', askingPrice: '100.00', status, author: 'BUYER', buyerName: 'Bob', createdAt: Date.now() }])));
    await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json([])));
    await page.route('**/api/offers/41/accept', (r) => {
      if (refuse) { refuse = false; return r.fulfill(json({ code: 'TRY_AGAIN', message: 'Not just now.' }, 409)); }
      status = 'ACCEPTED';
      return r.fulfill(json({ finalPrice: 80 }));
    });
    await page.goto(path);
    const offer = page.getByRole('group', { name: 'Offer on Red Hat' });
    const counter = offer.getByRole('button', { name: /^Counter/ });
    await press(counter);
    await expect(offer.getByRole('textbox').first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(counter).toBeFocused();
    await press(counter);
    await press(offer.getByRole('button', { name: 'Cancel counter' }));
    await expect(counter).toBeFocused();

    const accept = offer.getByRole('button', { name: /^Accept/ });
    await press(accept);
    await answer(page, /^Sell for /);
    // Refused: the button that was pressed has it back.
    await expect(page.getByText('Not just now.').first()).toBeVisible();
    await expect(accept).toBeFocused();
    await accept.press('Enter');
    await answer(page, /^Sell for /);
    await expect(accept).toHaveCount(0);
    await expect(page.locator('.offer-tabs [role="tab"][aria-selected="true"]')).toBeFocused();
  });
}

test('adding Trade Protection keeps focus on that trade', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/trades', (r) => r.fulfill(json([7, 8].map((id) => ({ id, itemId: id, itemName: 'Hat ' + id, price: 30, buyerUserId: 1, sellerUserId: 2,
    sellerName: 'Bob', state: 'PENDING_SELLER_SEND', createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 9e7 })))));
  await page.route('**/api/trades/*/protection', (r) => r.fulfill(json(r.request().method() === 'POST'
    ? { id: 1, status: 'ACTIVE', coverageAmount: 30 } : { protected: false, protection: null })));
  await page.goto('/profile/trades');
  const mine = page.locator('#trade-7');
  await mine.getByRole('button', { name: /^Details of/ }).click();
  await press(mine.getByRole('button', { name: /^Enable Protection/ }));
  await expect(mine.getByText('Trade Protected')).toBeVisible();
  await expect(mine.getByRole('link', { name: 'Hat 7' }).first()).toBeFocused();
});

test('a page opened from the page before takes focus', async ({ page }) => {
  await page.goto('/market');
  await press(page.locator('.grid-card-link').first());
  await expect(page).toHaveURL(/\/item\/\d+/);
  await expect(page.locator('main.item-page')).toBeFocused();
  // Tab goes on inside the page, not from the logo.
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => !!document.activeElement.closest('main.item-page'))).toBe(true);
  // A link in the header is still there after it is pressed, and keeps focus.
  const link = page.getByRole('link', { name: 'Database', exact: true }).first();
  await press(link);
  await expect(page).toHaveURL(/\/db/);
  await page.waitForTimeout(500);
  await expect(link).toBeFocused();
});

test('a refused bid is read out', async ({ page }) => {
  await signedIn(page);
  const l = { id: 90, price: 5, currentBid: 5, bidCount: 1, status: 'ACTIVE', listingType: 'AUCTION', sellerUserId: 2, sellerName: 'Bob',
    listedAt: Date.now() - 1e6, expiresAt: Date.now() + 9e6 };
  const item = { id: 5, name: 'Red Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 5, supply: 1 };
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([{ ...l, item }])));
  await page.goto('/item/5');
  const amount = page.getByRole('textbox', { name: 'Bid amount in US dollars' });
  await amount.fill('0.01');
  await press(page.getByRole('button', { name: 'Place Bid' }));
  await expect(page.getByRole('alert').filter({ hasText: 'Minimum bid is' })).toBeVisible();
  await expect(amount).toHaveAccessibleDescription(/Minimum bid is/);
});

test('the edge of a field stands out from what is around it', async ({ page }) => {
  await signedIn(page);
  await page.goto('/market');
  const low = await page.locator('.search-input, .price-input, .discount-select').evaluateAll((fields) => {
    const rgb = (c) => c.match(/[\d.]+/g).map(Number);
    const light = (c) => rgb(c).slice(0, 3).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
    return fields.filter((f) => f.checkVisibility()).map((f) => {
      let at = f.parentElement;
      while (at.parentElement && rgb(getComputedStyle(at).backgroundColor)[3] === 0) at = at.parentElement;
      const [a, b] = [light(getComputedStyle(f).borderBottomColor), light(getComputedStyle(at).backgroundColor)].sort((x, y) => y - x);
      return (a + 0.05) / (b + 0.05);
    });
  });
  expect(low.length).toBeGreaterThan(2);
  expect(Math.min(...low)).toBeGreaterThanOrEqual(3);
});
