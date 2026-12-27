// What a phone visitor from an ad or a shared link lands on.
const { test, expect } = require('@playwright/test');

test.use({ viewport: { width: 390, height: 844 } });

for (const [name, path, read] of [
  ['a search link', '/market?q=hat&utm_source=ad&gclid=1', '/api/listings?sort=price_desc&search=hat'],
  ['a category link', '/market?category=Hats&max=5.50', '/api/listings?sort=price_desc&category=Hats&maxPrice=5.5'],
  ['a stall link', '/stall/1', '/api/listings/stall/1'],
]) {
  test(`${name} has its listings on the way before the app's code, and asks once`, async ({ page }) => {
    const asked = [];
    page.on('request', r => { const u = new URL(r.url()); asked.push(u.pathname + u.search); });
    let release;
    const held = new Promise(r => { release = r; });
    await page.route(u => u.pathname === '/js/app.js', async r => { await held; await r.continue(); });
    await page.goto(path, { waitUntil: 'commit' });
    await expect.poll(() => asked.filter(u => u === read).length).toBe(1);
    release();
    await expect(page.locator('#main a[href^="/item/"]').first()).toBeVisible({ timeout: 20_000 });
    expect(asked.filter(u => u === read)).toHaveLength(1);
  });
}

test('a category link has one name before and after the app takes over', async ({ page, request }) => {
  const html = await (await request.get('/market?category=Hats')).text();
  const named = html.match(/<title>([^<]*)/)[1];
  expect(named).toBe('Marketplace: Hats · SkinBox');
  await page.goto('/market?category=Hats');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Marketplace: Hats');
  await expect(page).toHaveTitle(named);
});

test('a wrong address is not previewed as the front page', async ({ request }) => {
  const res = await request.get('/no-such-page');
  expect(res.status()).toBe(404);
  const html = await res.text();
  expect(html).toContain('<title>Page not found · SkinBox</title>');
  expect(html).toContain('og:title" content="Page not found · SkinBox"');
  expect(html).toContain('og:description" content="Nothing is at this address.');
  expect(html).not.toContain('property="og:url"');
});

test('a sold-out item offers a guest a way on besides signing in', async ({ page }) => {
  await page.route(/\/api\/listings\/item\/4(\?|$)/, r => r.fulfill({ json: [] }));
  await page.route(/\/api\/listings\?/, r => r.fulfill({ json: [] }));
  await page.goto('/item/4');
  await expect(page.getByRole('button', { name: 'Sign in for a restock alert' })).toBeVisible();
  await page.getByRole('link', { name: 'See what is for sale', exact: true }).click();
  await expect(page).toHaveURL(/\/market$/);
});

test('a link to an ended auction does not call it up for auction', async ({ page, request }) => {
  const item = await (await request.get('/api/items/4')).json();
  await page.route(/\/api\/listings\/990(\?|$)/, r => r.fulfill({ json: {
    id: 990, item, listingType: 'AUCTION', status: 'EXPIRED', price: 2, currentBid: null, bidCount: 0,
    sellerUserId: 2, sellerName: 'sam', listedAt: Date.now() - 9e7, expiresAt: Date.now() - 3.6e6 } }));
  await page.route('**/api/bids/listing/990', r => r.fulfill({ json: [] }));
  await page.goto('/item/4?listing=990');
  await expect(page.getByRole('heading', { name: 'The auction you opened' })).toBeVisible();
  await expect(page.locator('#main')).toContainText('Bidding on this copy is over.');
  await expect(page.locator('#main')).not.toContainText('Another copy, up for auction');
  await expect(page.locator('#main').getByRole('button', { name: /Sign in to buy/ }).first()).toBeVisible();
});

test('coming back from Steam keeps the auction and filters the address named', async ({ page }) => {
  await page.goto('/item/4?listing=990&utm_source=ad&login=failed');
  await expect(page.getByText('Steam sign-in failed. Please try again.')).toBeVisible();
  await expect(page).toHaveURL(/\/item\/4\?listing=990&utm_source=ad$/);
  await page.goto('/stall/1?order=newest&login=failed&reason=upsert');
  await expect(page.getByText('Steam sign-in failed. Please try again.')).toBeVisible();
  await expect(page).toHaveURL(/\/stall\/1\?order=newest$/);
});

test('one Back after signing in leaves the page signed in from', async ({ page }) => {
  await page.goto('/help');
  await page.evaluate(() => sessionStorage.setItem('sb_login_return_url', '/item/4?listing=990&gclid=1'));
  await page.goto('/item/4?listing=990&gclid=1&login=success');
  await expect(page).toHaveURL(/\/item\/4\?listing=990&gclid=1$/);
  await expect(page.locator('#main h1').first()).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/help$/);
});

test('a link to a stall that is gone shows what is for sale, as a gone item does', async ({ page }) => {
  for (const path of ['/stall/999999', '/item/999999']) {
    await page.goto(path);
    await expect(page.getByRole('region', { name: 'Listings on the market now' }).locator('a[href^="/item/"]').first()).toBeVisible();
  }
});

test('a stall that is gone says so where the loading shapes were, without a jump', async ({ page }) => {
  await page.addInitScript(() => {
    window.__shift = 0;
    new PerformanceObserver(l => l.getEntries().forEach(e => { window.__shift += e.value; })).observe({ type: 'layout-shift', buffered: true });
  });
  let answer;
  const held = new Promise(r => { answer = r; });
  await page.route('**/api/listings/stall/999999*', async r => { await held; await r.continue(); });
  await page.goto('/stall/999999');
  await expect(page.getByRole('status', { name: 'Loading stall' })).toBeVisible();
  answer();
  await expect(page.locator('.no-stall')).toContainText('Stall not found');
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.__shift)).toBeLessThan(0.02);
});
