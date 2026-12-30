// @ts-check
// Lists that hid part of themselves or read as running text, a review that
// came with five stars already chosen, and My Stall's tabs on a phone.
const { test, expect } = require('@playwright/test');
const { question } = require('./ask');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true,
  email: 'me@example.com', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const now = Date.now();
const box = async (l) => { const b = await l.boundingBox(); if (!b) throw new Error('not drawn'); return b; };

async function signedIn(page) {
  await page.addInitScript(() => localStorage.setItem('sb_cookie_consent', 'all'));
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, loggedIn: true, balance: 500, currency: 'USD' })));
}

const IDS = Array.from({ length: 11 }, (_, i) => 990001 + i);
async function elevenInCart(page) {
  await signedIn(page);
  const rows = IDS.map((id, i) => ({ id, price: 1 + i, status: 'ACTIVE', active: true, listingType: 'BUY_NOW', sellerUserId: 2, sellerName: 'bob',
    item: { id: 500 + i, name: `Hat number ${i + 1}`, category: 'Hats', rarity: 'Standard' } }));
  await page.addInitScript((r) => {
    localStorage.setItem('sb_cart', JSON.stringify(r.map((l) => ({ id: l.id, itemId: l.item.id, name: l.item.name, price: l.price, thumb: null, sellerUserId: 2, sellerName: 'bob' }))));
    localStorage.setItem('sb_cart_synced:1', '1');
  }, rows);
  await page.route('**/api/cart', (r) => r.fulfill(json(IDS)));
  await page.route(/\/api\/listings\/99\d+$/, (r) => r.fulfill(json(rows.find((l) => r.request().url().endsWith('/' + l.id)))));
}

test('the cart menu says how many more items there are without scrolling', async ({ page }) => {
  await elevenInCart(page);
  await page.goto('/faq');
  const cart = page.locator('.nav-cart-wrap');
  await cart.hover({ timeout: 20_000 });
  const more = cart.getByText('+5 more', { exact: true });
  await expect(more).toBeVisible();
  const m = await box(more), list = await box(cart.locator('.content')), foot = await box(cart.locator('.footer'));
  expect(m.y).toBeGreaterThanOrEqual(list.y + list.height - 1);
  expect(m.y + m.height).toBeLessThanOrEqual(foot.y + 1);
});

for (const [width, height] of [[390, 844], [768, 1024], [1440, 900]]) {
  test(`Confirm purchase has one scroll for its eleven rows at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await elevenInCart(page);
    await page.goto('/cart');
    await page.getByRole('button', { name: /^Checkout/ }).first().click({ timeout: 20_000 });
    const list = page.locator('.cart-confirm-list');
    await expect(list.locator('.cart-confirm-row')).toHaveCount(11);
    expect(await list.evaluate((e) => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(1);
    // The button that pays stays in reach while the rows scroll under it.
    const pay = page.locator('.cart-confirm-actions .btn').last();
    await expect(pay).toBeInViewport({ ratio: 1 });
    await list.locator('.cart-confirm-row').last().scrollIntoViewIfNeeded();
    await expect(pay).toBeInViewport({ ratio: 1 });
  });

  test(`Sold opens right under My Stall's tabs with deposits waiting at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await signedIn(page);
    await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([])));
    await page.route('**/api/listings/my-stall/sold*', (r) => r.fulfill(json([])));
    await page.route('**/api/listings/my-stall/pending-escrow', (r) => r.fulfill(json([501, 502].map((id) => ({
      listing: { id, price: 5, item: { id: 9, name: 'Waiting Hat ' + id, category: 'Hats' } },
      escrow: { custodyState: 'AWAITING_DEPOSIT', offerSent: true, message: 'Waiting.', botSteamId: '1', botName: 'bot', securityCode: 'V6EN' } })))));
    await page.route('**/api/listings/my-stall/bot-custody', (r) => r.fulfill(json({ heldListingIds: [], returning: [] })));
    await page.goto('/me/stall');
    const rows = page.locator('.stall-held-row'), sold = page.getByRole('tab', { name: /^Sold/ });
    await expect(rows).toHaveCount(2, { timeout: 20_000 });
    expect((await box(sold)).y).toBeLessThan((await box(rows.first())).y);
    await expect(sold).toBeInViewport({ ratio: 1 });
    await sold.click();
    // One line keeps the wait in sight; the full rows are on Active.
    await expect(rows).toHaveCount(0);
    const note = page.getByTestId('stall-held-note');
    await expect(note).toContainText('2 listings are waiting for your item.');
    expect((await box(note)).height).toBeLessThan(120);
    await note.getByRole('link', { name: 'Show' }).click();
    await expect(rows).toHaveCount(2);
    await expect(page.getByRole('tab', { name: /^Active/ })).toBeFocused();
  });

  test(`listing many at once shows the prices in one right-hand column at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await signedIn(page);
    await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ count: 20, assetCount: 20, lastSyncedAt: now,
      items: Array.from({ length: 20 }, (_, i) => ({ assetId: String(1000 + i), assetIds: [String(1000 + i)], quantity: 1,
        name: i === 3 ? 'Founders Edition Reinforced Tactical Welding Helmet With Tinted Visor (2026)' : `Skin ${i + 1}`,
        type: 'Hat', iconUrl: null, tradable: true, marketable: true, category: 'Hats', rarity: 'Standard', catalogueId: 1000 + i,
        suggestedPrice: 5 + i * 100, steamPrice: null, listedCount: 0, listableQuantity: 1, listableAssetIds: [String(1000 + i)], unlistableReason: null })) })));
    await page.goto('/sell');
    await page.getByTestId('bulk-select-more').click({ timeout: 20_000 });
    await page.getByRole('button', { name: 'List 20 items' }).click();
    const rows = question(page).getByRole('listitem');
    await expect(rows).toHaveCount(20);
    await expect(rows.nth(1)).toHaveText('Skin 2 $105.00');
    const edges = await rows.evaluateAll((els) => els.map((e) => {
      const p = /** @type {Element} */ (e.lastElementChild).getBoundingClientRect(), n = /** @type {Element} */ (e.firstElementChild).getBoundingClientRect();
      return { right: Math.round(p.right), gap: p.left - n.right, lines: p.height };
    }));
    expect(new Set(edges.map((e) => e.right)).size).toBe(1);
    expect(edges.every((e) => e.gap >= 8 && e.lines < 30)).toBe(true);
    await expect(question(page).getByRole('button', { name: 'List 20 items' })).toBeInViewport({ ratio: 1 });
    await expect(question(page)).toContainText('You can cancel each listing in My Stall, and change its price once it is on sale.');
  });
}

const WHY = 'Choose 1 to 5 stars to submit your review.';

test('a review of a trade starts with no star, and Submit waits for one', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/trades', (r) => r.fulfill({ ...json([{ id: 41, state: 'VERIFIED', buyerUserId: 1, sellerUserId: 7, itemName: 'Cardboard Crown',
    counterpartyName: 'dave', price: 12.5, createdAt: now }]), headers: { 'X-Total-Count': '1' } }));
  const sent = [];
  await page.route('**/api/reviews', (r) => { sent.push(r.request().postDataJSON()); return r.fulfill(json({ id: 1 })); });
  await page.goto('/profile/trades');
  await page.getByRole('button', { name: /^Details of/ }).click({ timeout: 20_000 });
  await page.getByRole('button', { name: /Leave Review for Cardboard Crown/ }).click({ timeout: 20_000 });
  const dlg = page.getByRole('dialog', { name: 'Leave a review' });
  await expect(dlg.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(dlg.getByText(WHY)).toBeVisible();
  const submit = dlg.getByRole('button', { name: 'Submit review' });
  await expect(submit).toHaveAccessibleDescription(WHY);
  await submit.click({ force: true });
  // Refused: the stars take the focus, nothing is sent.
  await expect(dlg.getByRole('radio', { name: '1 star' })).toBeFocused();
  expect(sent).toEqual([]);
  await dlg.getByRole('radio', { name: '4 stars' }).click();
  await expect(dlg.getByText(WHY)).toHaveCount(0);
  await submit.click();
  await expect.poll(() => sent.map((s) => s.rating)).toEqual([4]);
});

test('a review on the stall starts with no star, and Submit waits for one', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/listings/stall/9**', (r) => r.fulfill(json({ seller: { id: 9, displayName: 'dave' }, listings: [] })));
  await page.route('**/api/listings/stall/9/recent-sales**', (r) => r.fulfill(json([])));
  await page.route('**/api/reviews/user/9**', (r) => r.fulfill(json([])));
  await page.route('**/api/reviews/eligible/9', (r) => r.fulfill(json([{ tradeId: 5, itemName: 'Top Hat', price: 2, settledAt: now, reviewed: false }])));
  const sent = [];
  await page.route('**/api/reviews', (r) => { sent.push(r.request().postDataJSON()); return r.fulfill(json({ id: 1 })); });
  await page.goto('/stall/9');
  await page.getByRole('button', { name: 'Write review' }).click({ timeout: 20_000 });
  const stars = page.locator('.stall-review-stars-picker');
  await expect(stars.locator('.on, [aria-pressed="true"]')).toHaveCount(0);
  await expect(page.getByText(WHY)).toBeVisible();
  const submit = page.getByRole('button', { name: 'Submit review' });
  await expect(submit).toHaveAccessibleDescription(WHY);
  await submit.click({ force: true });
  await expect(stars.getByRole('button', { name: '1 star' })).toBeFocused();
  expect(sent).toEqual([]);
  await stars.getByRole('button', { name: '2 stars' }).click();
  await expect(page.getByText(WHY)).toHaveCount(0);
  await submit.click();
  await expect.poll(() => sent.map((s) => s.rating)).toEqual([2]);
});

for (const width of [390, 768, 1440]) {
  test(`staff Announce: the text in the hours field fits at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await signedIn(page);
    await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
    await page.route('**/api/admin/announcements', (r) => r.fulfill(json([])));
    await page.goto('/admin?tab=announce');
    const field = page.getByRole('spinbutton', { name: 'Auto-expire in hours', exact: true });
    await expect(field).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('Auto-expire in hours', { exact: true })).toBeVisible();
    const room = await field.evaluate((e) => {
      const s = getComputedStyle(e), c = /** @type {any} */ (document.createElement('canvas').getContext('2d'));
      c.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
      return e.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) - 16 - c.measureText(/** @type {any} */ (e).placeholder).width;
    });
    expect(room).toBeGreaterThan(0);
  });
}
