// @ts-check
const { test, expect } = require('@playwright/test');

// What someone who never heard of SkinBox meets first (round 41).
const item = { id: 616161, name: 'Newcomer Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 3 };
const row = (id, price, sellerUserId) => ({ id, listingType: 'BUY_NOW', status: 'ACTIVE', price, sellerUserId, sellerName: 'dave', listedAt: Date.now(), item });
const json = (o) => ({ contentType: 'application/json', body: JSON.stringify(o) });

for (const [width, height] of [[360, 800], [390, 844]]) {
  test(`the front page's big picture shows its name and price above the bottom bar at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    const tag = page.locator('.hero-window .hero-tag').first();
    await expect(tag).toBeVisible({ timeout: 20_000 });
    const bar = await page.locator('.csfloat-mobile-nav').boundingBox().catch(() => null);
    const box = await tag.boundingBox();
    expect((box?.y ?? 9999) + (box?.height ?? 0)).toBeLessThanOrEqual(bar ? bar.y : height - 60);
    await expect(page.locator('.csfloat-home-hero-sub')).toContainText('Not sent within 3 days? You get your money back in your SkinBox wallet.');
  });
}

test('the front page search works before the app is there, keeps what was typed, and finds it', async ({ page }) => {
  let release = () => {};
  const held = new Promise((ok) => { release = () => ok(null); });
  await page.route((u) => u.pathname === '/js/app.js', async (r) => { await held; await r.continue(); });
  await page.goto('/', { waitUntil: 'commit' });
  const box = page.getByRole('searchbox', { name: 'Search the market' });
  await box.fill('hood');
  release();
  await expect(page.locator('.boot-skel')).toHaveCount(0, { timeout: 15_000 });
  await expect(box).toHaveValue('hood');
  await expect(box).toBeFocused();
  await box.press('Enter');
  await expect(page).toHaveURL(/\/market\?q=hood/);
  await expect(page.locator('.search-input')).toHaveValue('hood');
  await expect(page.getByText(/Hoodie/).first()).toBeVisible({ timeout: 15_000 });
});

test('an item page shows its name and price while the app is on its way, and through the change-over', async ({ page, request }) => {
  const live = (await (await request.get('/api/listings?sort=price_desc&limit=9&showcase=true')).json()).items.find((l) => l.listingType === 'BUY_NOW');
  let release = () => {};
  const held = new Promise((ok) => { release = () => ok(null); });
  await page.route((u) => u.pathname === '/js/app.js', async (r) => { await held; await r.continue(); });
  let open = () => {};
  const copies = new Promise((ok) => { open = () => ok(null); });
  await page.route(/\/js\/item-modal\.js/, async (r) => { await copies; await r.continue(); });
  await page.goto(`/item/${live.item.id}`, { waitUntil: 'commit' });
  const name = page.locator('.item-panel .modal-name');
  await expect(name).toHaveText(live.item.name);
  const price = await page.locator('.boot-skel .item-price .accent').innerText();
  expect(price).toMatch(/^\$[\d,]+\.\d\d$/);
  release();
  await expect(page.getByTestId('item-skeleton')).toBeVisible({ timeout: 15_000 });
  await expect(name).toHaveText(live.item.name);
  await expect(page.locator('.item-panel .item-price .accent')).toHaveText(price);
  open();
  await expect(page.locator('h1.modal-name')).toHaveText(live.item.name, { timeout: 15_000 });
  await expect(page.locator('.item-price .accent')).toHaveText(price);
});

test('after a purchase the page says so, also after a reload, and shows no red shortfall', async ({ page }) => {
  let sold = false;
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: sold ? 0 : 3, currency: 'USD', loggedIn: true })));
  await page.route(`**/api/items/${item.id}`, (r) => r.fulfill(json(item)));
  await page.route(`**/api/listings/item/${item.id}*`, (r) => r.fulfill(json(sold ? [row(9902, 4, null)] : [row(9901, 3, 999), row(9902, 4, null)])));
  await page.route('**/api/listings/9901/buy', (r) => { sold = true; return r.fulfill(json({ success: true, itemName: item.name, price: 3, tradeOpened: 88 })); });
  await page.goto('/api/auth/steam/dev-login?userId=5&next=/faq');
  await page.route('**/api/auth/steam/me', async (r) => {
    const me = await (await r.fetch()).json();
    await r.fulfill(json({ ...me, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdefgh' }));
  });
  await page.goto(`/item/${item.id}`);
  await expect(page.getByTestId('bought-note')).toHaveCount(0);
  await page.locator('.item-rail-actions-buy').click({ timeout: 20_000 });
  await page.getByRole('dialog', { name: 'Confirm purchase' }).getByRole('button', { name: /Confirm purchase/ }).click();
  const note = page.getByTestId('bought-note');
  await expect(note).toContainText('You bought this for $3.00. What you see below is another copy.');
  await expect(page.locator('.item-price .accent')).toHaveText('$4.00');
  await expect(page.locator('.item-panel .item-note.is-bad')).toHaveCount(0);
  await page.reload();
  await expect(note).toContainText('You bought this for $3.00.', { timeout: 15_000 });
  await expect(note.getByRole('link', { name: 'Open the trade' })).toHaveAttribute('href', '/profile/trades');
});

test('an empty watchlist does not ask for a sign-in the heart does not need', async ({ page }) => {
  await page.goto('/watchlist');
  const empty = page.locator('.empty-state');
  await expect(empty).toContainText('Tap the ♡ on any item', { timeout: 15_000 });
  await expect(empty).not.toContainText('Sign in through Steam, then');
  await expect(empty.getByRole('link', { name: 'Browse the market' })).toHaveAttribute('href', '/market');
});
