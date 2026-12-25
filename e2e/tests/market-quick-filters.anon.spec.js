// @ts-check
const { test, expect } = require('@playwright/test');

// Deals, minimum discount, New and Affordable only sifted the 100 listings
// already loaded: with every match on page 2 the market said "No matches on
// this page". They are now part of the request. The API is stood in for here
// (the demo stock fits one page); its own rules are MarketQuickFiltersDbSpec's.
const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';

const row = (id, name, price, over = {}) => ({ id, price, listingType: 'BUY_NOW', status: 'ACTIVE', listedAt: 1, sellerName: 's',
  item: { id: 1000 + id, name: `${name} ${id}`, category: 'Hats', rarity: 'Standard', steamPrice: 10 }, ...over });
// 100 dear listings first, then the 130 the filters are after.
const DEAR = Array.from({ length: 100 }, (_, i) => row(i + 1, 'Dear', 500));
const CHEAP = Array.from({ length: 130 }, (_, i) => row(i + 101, 'Cheap', 4));

async function market(page, path, { balance } = {}) {
  const asked = [];
  await page.route((u) => u.pathname === '/api/listings', (r) => {
    const q = new URL(r.request().url()).searchParams;
    asked.push(q);
    const on = ['deals', 'discount', 'new'].some((k) => q.get(k)) || (q.get('aff') && balance);
    const all = on ? CHEAP : [...DEAR, ...CHEAP];
    const offset = +(q.get('offset') || 0);
    const items = all.slice(offset, offset + 100);
    return r.fulfill({ contentType: 'application/json',
      body: JSON.stringify(offset ? { items, total: all.length, limit: 100, offset } : items) });
  });
  await page.goto(JAR + path);
  return asked;
}
const meta = (page) => page.locator('.results-meta');
const cards = (page) => page.locator('.listing-grid .grid-card-link');

for (const [label, param, value, turnOn] of [
  ['Deals', 'deals', '1', (p) => p.getByRole('button', { name: 'Deals below Steam' }).click()],
  ['New', 'new', '1', (p) => p.getByRole('button', { name: 'New in 24 hours' }).click()],
  ['minimum discount', 'discount', '20', (p) => p.getByLabel('Minimum discount % vs Steam Market price').selectOption('20')],
]) {
  test(`${label}: matches past the first 100 listings show at once, and Load more keeps to them`, async ({ page }) => {
    const asked = await market(page, '/market');
    await expect(meta(page)).toHaveText('100+ items found', { timeout: 20_000 });
    await turnOn(page);
    await expect(cards(page).first()).toContainText('Cheap');
    await expect(meta(page)).toHaveText('100+ items found');
    await expect(page).toHaveURL(new RegExp(`[?&]${param}=${value}(&|$)`));
    await page.getByRole('button', { name: /Load more/ }).click();
    await expect(meta(page)).toHaveText('130 items found');
    await expect(cards(page).filter({ hasText: 'Dear' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Load more/ })).toHaveCount(0);
    const [first, more] = asked.slice(-2);
    expect([first.get(param), more.get(param)]).toEqual([value, value]);
    expect(more.get('sort')).toBe(first.get('sort'));

    // Taking the filter's chip off asks for the whole market again.
    await page.locator('.active-filters .filter-chip').first().click();
    await expect(cards(page).first()).toContainText('Dear');
    expect(asked.at(-1).get(param)).toBeNull();
  });
}

test('a shared link and a saved search ask the server for their quick filters', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('sb_saved_searches', JSON.stringify([
    { id: 7, name: 'Fresh bargains', search: '', category: 'All', rarity: 'All', sort: 'newest', minDiscountPct: 10, dealsOnly: true, newOnly: true, listingType: 'ALL' }])));
  const asked = await market(page, '/market?deals=1&discount=30');
  await expect(cards(page).first()).toContainText('Cheap', { timeout: 20_000 });
  expect(asked.every((q) => q.get('deals') === '1' && q.get('discount') === '30' && !q.get('new'))).toBe(true);
  await page.getByLabel('Apply a saved search').selectOption('7');
  await expect.poll(() => { const q = asked.at(-1); return [q.get('deals'), q.get('discount'), q.get('new'), q.get('sort')].join(); })
    .toBe('1,10,1,newest');
  await expect(page).toHaveURL(/discount=10/);
});

test('Affordable: the server compares with the wallet, the balance stays out of every address', async ({ page }) => {
  let balance = 43.21;
  const json = (body) => (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(body()) });
  await page.route('**/api/**', json(() => ({})));
  await page.route('**/api/auth/steam/me', json(() => ({ id: 7, displayName: 'Pat', role: 'USER', signedIn: true, sessionEpoch: 0 })));
  await page.route(/\/api\/wallet(\?|$)/, json(() => ({ id: 1, loggedIn: true, balance, currency: 'USD' })));
  const asked = await market(page, '/market', { balance });
  await page.getByRole('button', { name: /^Under / }).click({ timeout: 20_000 });
  await expect(cards(page).first()).toContainText('Cheap');
  await expect(page).toHaveURL(/[?&]aff=1/);
  expect(asked.at(-1).get('aff')).toBe('1');
  expect(asked.some((q) => q.toString().includes('43.21'))).toBe(false);

  // Money in or out changes what is affordable, so the grid is asked again.
  const before = asked.length;
  balance = 12.34;
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('sb:wallet-changed')));
  await expect(page.getByRole('button', { name: /^Under .*12\.34/ })).toBeVisible();
  await expect.poll(() => asked.length).toBeGreaterThan(before);
});
