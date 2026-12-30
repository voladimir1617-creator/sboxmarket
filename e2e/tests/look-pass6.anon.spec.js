// @ts-check
// Ten things that looked or read wrong. Every answer is given here, so nothing
// on the test server changes.
const { test, expect } = require('@playwright/test');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0,
  tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const NOW = Date.now();
const BOT = { botSteamId: '76561190000000001', botName: 'SkinBox bot', securityCode: 'V6EN' };
const hat = (id, name) => ({ id, name, category: 'Hats', rarity: 'Standard', lowestPrice: 3 });

async function signedIn(page, me = ME) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(me)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 100 })));
}
const HELD = { listing: { id: 501, price: 3.25, item: hat(9, 'Fake Wizard Hat') },
  escrow: { custodyState: 'AWAITING_DEPOSIT', offerSent: true, message: "Waiting for you to accept our bot's Steam trade offer. Your listing goes live after a safety hold.", ...BOT } };
const heldStall = async (page, listings = []) => {
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json(listings)));
  await page.route('**/api/listings/my-stall/pending-escrow', (r) => r.fulfill(json([HELD])));
  await page.route('**/api/listings/my-stall/bot-custody', (r) => r.fulfill(json({ heldListingIds: [], returning: [
    { listingId: 502, name: 'Lunar Jacket 2026', state: 'OFFER_SENT', message: 'Accept the offer in Steam to take your item back.', ...BOT }] })));
};
const box = async (l) => { const b = await l.boundingBox(); if (!b) throw new Error('not drawn'); return b; };

for (const [width, height] of [[390, 844], [768, 1024], [1440, 900]]) {
  test(`items waiting for the bot, and coming back, read as steps and a code at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await signedIn(page);
    await heldStall(page);
    await page.goto('/me/stall');
    for (const cls of ['.stall-held-row', '.stall-returning-row']) {
      const row = page.locator(cls);
      await expect(row).toBeVisible({ timeout: 20_000 });
      expect((await box(row.locator('.bot-offer-main'))).width).toBeGreaterThan(200);
      expect((await box(row)).height).toBeLessThan(330);
      // Number and words apart, the steps beside each other.
      const dots = row.locator('.bot-step-dot'), labels = row.locator('.bot-step-label');
      await expect(labels).toHaveCount(3);
      const dot = await box(dots.nth(1)), label = await box(labels.nth(1));
      expect(label.x - dot.x - dot.width).toBeGreaterThan(3);
      expect(Math.abs((await box(labels.nth(0))).y - label.y)).toBeLessThan(2);
      const code = await box(row.locator('.bot-code-label').first()), value = await box(row.locator('.bot-code-value'));
      expect(value.x - code.x - code.width).toBeGreaterThan(3);
      const from = await box(row.getByTestId('bot-code-from'));
      expect(from.x > value.x + value.width + 3 || from.y >= value.y + value.height - 4).toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });
}

test('the cart menu fills in its rows on any page', async ({ page }) => {
  await signedIn(page);
  await page.addInitScript(() => {
    localStorage.setItem('sb_cart', JSON.stringify([{ id: 990001, itemId: null, name: 'Loading…', price: null, thumb: null }]));
    localStorage.setItem('sb_cart_synced:1', '1');
  });
  await page.route('**/api/cart', (r) => r.fulfill(json([990001])));
  await page.route('**/api/listings/990001', (r) => r.fulfill(json({ id: 990001, price: 2.5, status: 'ACTIVE', listingType: 'BUY_NOW',
    sellerUserId: 2, sellerName: 'bob', item: hat(4, 'Race Test Hat') })));
  await page.goto('/faq');
  const cart = page.locator('.nav-cart-wrap');
  await expect(cart).toBeVisible({ timeout: 20_000 });
  await cart.hover();
  await expect(cart).toContainText('Race Test Hat');
  await expect(cart).toContainText('$2.50');
  await expect(cart).not.toContainText('Loading…');
});

test('a purchase from SkinBox offers support, one from a person can be reported', async ({ page }) => {
  await signedIn(page);
  const trade = (id, more) => ({ id, listingId: id, itemId: 12, itemName: 'Hat ' + id, buyerUserId: 1, price: 15, feeAmount: 0.3,
    state: 'PENDING_BUYER_CONFIRM', createdAt: NOW - 3600_000, updatedAt: NOW - 600_000, sentAt: NOW - 600_000, expiresAt: NOW + 7 * 864e5, unreadCount: 0, ...more });
  await page.route('**/api/trades', (r) => r.fulfill(json([trade(3030, { sellerUserId: null }), trade(3031, { sellerUserId: 2, counterpartyName: 'bob' })])));
  await page.route('**/api/support/tickets', (r) => r.fulfill(json([])));
  await page.goto('/profile/trades');
  await expect(page.locator('#trade-3031, .trade-row').first()).toBeVisible({ timeout: 20_000 });
  for (const more of await page.getByRole('button', { name: /^Details of/ }).all()) await more.click();
  await expect(page.getByRole('button', { name: /^Report / })).toHaveCount(1);
  await expect(page.getByRole('button', { name: /^Report bob/ })).toBeVisible();
  await page.getByRole('link', { name: /^Contact support about/ }).click();
  await expect(page.getByRole('textbox', { name: /subject/i })).toHaveValue('Help with trade #3030');
  await expect(page).toHaveURL(/\/support$/);
});

// Longest animation or transition on the page, in seconds.
const longest = (page) => page.evaluate(() => Math.max(...[...document.querySelectorAll('body *')].flatMap((e) =>
  [null, '::before', '::after'].flatMap((p) => {
    const s = getComputedStyle(e, p);
    return (s.transitionDuration + ',' + (s.animationName === 'none' ? '0s' : s.animationDuration)).split(',').map(parseFloat);
  }))));

test('Settings > Reduce motion stops the movement, there and after a reload', async ({ page }) => {
  await page.goto('/settings');
  const sw = page.getByRole('switch', { name: 'Reduce motion' });
  await expect(sw).toBeVisible({ timeout: 20_000 });
  expect(await longest(page)).toBeGreaterThan(0.1);
  await sw.click();
  await expect.poll(() => longest(page)).toBeLessThan(0.001);
  await page.goto('/market');
  await expect(page.locator('.grid-card').first()).toBeVisible({ timeout: 20_000 });
  expect(await longest(page)).toBeLessThan(0.001);
});

test('the device setting for less motion stops it too', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/market');
  await expect(page.locator('.grid-card').first()).toBeVisible({ timeout: 20_000 });
  expect(await longest(page)).toBeLessThan(0.001);
});

const inventory = (page, n) => page.route('**/api/steam/inventory*', (r) => {
  const items = Array.from({ length: n }, (_, k) => { const id = String(1001 + k); return { assetId: id, assetIds: [id], quantity: 1,
    name: `Hand-Stitched Vintage Aviator Bomber Jacket, Collector Series ${k + 1}`, type: 'Hat', iconUrl: null, tradable: true, marketable: true, category: 'Hats', rarity: 'Standard',
    catalogueId: 1001 + k, suggestedPrice: 5, steamPrice: null, listedCount: 0, listableQuantity: 1, listableAssetIds: [id], unlistableReason: null }; });
  return r.fulfill(json({ items, count: n, assetCount: n, lastSyncedAt: Date.now() }));
});

test('the question about listing 20 items opens at its title', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page);
  await inventory(page, 30);
  await page.goto('/sell');
  await page.getByTestId('bulk-select-more').click({ timeout: 20_000 });
  await page.getByRole('button', { name: 'List 20 items' }).click();
  const ask = page.locator('dialog.ask');
  await expect(ask).toBeVisible();
  const at = await ask.evaluate((d) => ({ long: d.scrollHeight > d.clientHeight, top: d.scrollTop,
    title: /** @type {Element} */ (d.querySelector('.ask-title')).getBoundingClientRect().top - d.getBoundingClientRect().top }));
  expect(at.long).toBe(true);
  expect(at.top).toBe(0);
  expect(at.title).toBeGreaterThan(0);
});

test('listing by keyboard lands on the reserved item in My Stall', async ({ page }) => {
  await signedIn(page);
  await inventory(page, 1);
  await heldStall(page);
  await page.route('**/api/listings/item/1001', (r) => r.fulfill(json([])));
  await page.route('**/api/items/1001/recent-sales', (r) => r.fulfill(json([])));
  await page.route('**/api/steam/list', (r) => r.fulfill(json({ listingId: 501, status: 'PENDING_ESCROW', price: 5 })));
  await page.goto('/sell');
  await page.getByRole('button', { name: /^List Hand-Stitched Vintage Aviator Bomber Jacket, Collector Series 1 for sale/ }).click({ timeout: 20_000 });
  await page.getByLabel('Asking price').fill('5');
  await page.getByRole('button', { name: 'List for Sale' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/me\/stall/);
  await expect(page.locator('.stall-held-row')).toBeFocused();
});

test('a copy SkinBox holds is not said to need a Steam trade URL', async ({ page }) => {
  await signedIn(page, { ...ME, tradeUrl: '' });
  const item = { ...hat(5, 'Red Hat'), lowestPrice: 20, isListed: true, supply: 2, totalSold: 5 };
  const copy = (id, price, sellerUserId) => ({ id, status: 'ACTIVE', listingType: 'BUY_NOW', price, sellerUserId, sellerName: sellerUserId ? 'eve' : null, listedAt: NOW, item });
  let list = [copy(70, 20, null), copy(71, 25, 8)];
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json(list)));
  await page.goto('/item/5');
  await expect(page.getByTestId('delivery-expectation-platform')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Steam trade URL needed.')).toHaveCount(0);
  // The cheapest copy is a person's: the line is true again.
  list = [copy(71, 25, 8), copy(70, 30, null)];
  await page.reload();
  await expect(page.getByTestId('delivery-expectation-seller')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Steam trade URL needed.')).toBeVisible();
});

test('a link in your own support message can be read', async ({ page }) => {
  await signedIn(page);
  const ticket = { id: 7, subject: 'Late trade', category: 'TRADE', status: 'WAITING_STAFF', createdAt: NOW - 864e5, updatedAt: NOW - 36e5 };
  await page.route('**/api/support/tickets', (r) => r.fulfill(json([ticket])));
  await page.route('**/api/support/tickets/7', (r) => r.fulfill(json({ ticket, messages: [
    { id: 1, author: 'USER', authorName: 'Me', body: 'Trade link: https://steamcommunity.com/tradeoffer/1/', createdAt: NOW - 864e5 }] })));
  await page.goto('/support');
  await page.getByRole('button', { name: /Open ticket #7/ }).click({ timeout: 20_000 });
  const link = page.locator('.support-msg-body a');
  await expect(link).toBeVisible();
  const ratio = await link.evaluate((a) => {
    const rgb = (c) => (c.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
    const lum = (c) => { const [r, g, b] = rgb(c).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const f = lum(getComputedStyle(a).color), b = lum(getComputedStyle(/** @type {Element} */ (a.closest('.support-msg'))).backgroundColor);
    return (Math.max(f, b) + 0.05) / (Math.min(f, b) + 0.05);
  });
  expect(ratio).toBeGreaterThanOrEqual(4.5);
});

test('the caption of the zoomed picture keeps clear of the screen edges', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page);
  const item = { ...hat(5, 'Founders Edition Reinforced Tactical Welding Helmet With Tinted Visor and Leather Neck Guard'), imageUrl: '/img/none.png' };
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([{ id: 70, status: 'ACTIVE', listingType: 'BUY_NOW', price: 20, sellerUserId: null, listedAt: NOW, item }])));
  await page.goto('/item/5');
  await page.locator('.modal-preview-zoom').click({ timeout: 20_000 });
  const text = await page.locator('.item-lightbox-cap').evaluate((e) => { const r = document.createRange(); r.selectNodeContents(e); const b = r.getBoundingClientRect(); return [b.left, innerWidth - b.right]; });
  expect(Math.min(...text)).toBeGreaterThanOrEqual(12);
});

test('My Stall keeps its search beside the listing-type buttons', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json(Array.from({ length: 30 }, (_, k) => ({ id: k + 1, price: 10, status: 'ACTIVE',
    listingType: k < 4 ? 'AUCTION' : 'BUY_NOW', sellerUserId: 1, listedAt: NOW, expiresAt: NOW + 864e5, item: hat(1001 + k, 'Skin ' + (k + 1)) })))));
  await page.goto('/me/stall');
  const search = page.getByLabel('Search your listings');
  await expect(search).toBeVisible({ timeout: 20_000 });
  const s = await box(search), c = await box(page.getByRole('group', { name: 'Listing type' }));
  expect(Math.abs(s.y + s.height / 2 - c.y - c.height / 2)).toBeLessThan(6);
  await search.fill('Skin 30');
  await expect(page.locator('.stall-row')).toHaveCount(1);
  await expect(search).toBeFocused();
});
