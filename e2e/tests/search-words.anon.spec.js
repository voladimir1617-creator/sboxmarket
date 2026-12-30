// @ts-check
const { test, expect } = require('@playwright/test');

// "hats", "hat wizard" and a typo all said nobody was selling that, with
// Wizard Hat on sale. Reads the demo stock; writes nothing.
const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';

test('words in any order and plurals find the skin', async ({ page }) => {
  await page.goto(`${JAR}/market?q=hats%20wizard`);
  const cards = page.locator('.listing-grid .grid-card-link');
  await expect(cards.first()).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.listing-grid').getByText('Wizard Hat').first()).toBeVisible();
  await expect(cards).toHaveCount(1);
});

test('a typo is offered the skin it was close to', async ({ page }) => {
  await page.goto(`${JAR}/market?q=wizzard`);
  const near = page.getByTestId('market-empty-near');
  await expect(near).toContainText('Did you mean', { timeout: 20_000 });
  await near.getByRole('link', { name: 'Wizard Hat' }).click();
  await expect(page).toHaveURL(/\/item\/\d+$/);
});

test('the suggestion list forgives a typo too', async ({ page }) => {
  await page.goto(`${JAR}/market`);
  await page.getByRole('combobox', { name: /search/i }).first().fill('hallowen');
  await expect(page.locator('#search-suggest-listbox')).toContainText('Halloween Hoodie 2025', { timeout: 20_000 });
});

test('with more pages to load, the listing count says "+" like the item count', async ({ page }) => {
  const row = (id) => ({ id, price: 5, listingType: 'BUY_NOW', status: 'ACTIVE', listedAt: 1, sellerName: 's',
    item: { id: 1 + (id % 40), name: 'Skin ' + (id % 40), category: 'Hats', rarity: 'Standard' } });
  await page.route(/\/api\/listings\?/, (r) => r.fulfill({ contentType: 'application/json',
    body: JSON.stringify(Array.from({ length: 100 }, (_, i) => row(i + 1))) }));
  await page.goto(`${JAR}/market`);
  await expect(page.locator('.results-meta')).toHaveText('40+ items found · 100+ listings', { timeout: 20_000 });
});

test('a word for a category or rarity finds its skins, dearest first as the sort says', async ({ page }) => {
  const names = page.locator('.listing-grid .grid-card-link');
  await page.goto(`${JAR}/market?q=boot`);
  await expect(names.first()).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.listing-grid')).toContainText('Banana Slippers');
  await page.goto(`${JAR}/market?q=limited%20lunar`);
  await expect(page.locator('.listing-grid')).toContainText('Lunar', { timeout: 20_000 });
  await page.goto(`${JAR}/market?q=hat`);
  await expect(page.locator('.listing-grid')).toContainText('Wizard Hat', { timeout: 20_000 });
  const shown = await page.locator('.listing-grid .grid-card-link').evaluateAll(a => a.map(x => x.getAttribute('aria-label') || x.textContent));
  const said = shown.map(t => /\bhat\b/i.test(t));
  expect(said).toContain(true);
  expect(said).toContain(false);
  const falls = async (cells) => {
    const prices = (await cells.allTextContents()).map(t => parseFloat((t.match(/\$([\d,]+\.\d\d)/) || [])[1]?.replace(/,/g, ''))).filter(n => n > 0);
    expect(prices.length).toBeGreaterThan(3);
    expect(prices).toEqual([...prices].sort((a, b) => b - a));
  };
  await falls(page.locator('.listing-grid .grid-price'));
  await page.goto(`${JAR}/db?q=hat&sort=price_desc`);
  await expect(page.getByRole('link', { name: /Open Wizard Hat detail/ })).toBeVisible({ timeout: 20_000 });
  await falls(page.locator('tbody td.accent'));
});

test('suggestions still put the skins named what was typed first', async ({ page }) => {
  const rows = await (await page.request.get('/api/items?q=hat&near=true&limit=8')).json();
  const said = rows.map((r) => /hat/i.test(r.name));
  expect(said[0]).toBe(true);
  expect(said.lastIndexOf(true)).toBeLessThan(said.includes(false) ? said.indexOf(false) : said.length);
});

test('nothing found says what was searched, on the market and the Database', async ({ page }) => {
  await page.goto(`${JAR}/market?q=purple%20hat`);
  await expect(page.locator('.empty-state')).toContainText('A color is found only when it is in the name', { timeout: 20_000 });
  await page.goto(`${JAR}/db?q=wizzard`);
  await expect(page.locator('.empty-state')).toContainText('names, categories and rarities', { timeout: 20_000 });
  await expect(page.getByTestId('market-empty-near').getByRole('link', { name: 'Wizard Hat' })).toBeVisible();
});

test('words that name a filter lead to it, not to "nobody sells that"', async ({ page }) => {
  const offer = page.getByTestId('market-empty-filters').getByRole('link');
  for (const [q, address] of [
    ['boots under $5', { category: 'Boots', max: '5' }],
    ['limited hats under 50', { category: 'Hats', rarity: 'Limited', max: '50' }],
    ['under 5', { max: '5' }],
    ['limited lunar over 1', { q: 'lunar', rarity: 'Limited', min: '1' }],
  ]) {
    await page.goto(`${JAR}/market?q=${encodeURIComponent(q)}`);
    await expect(offer, q).toHaveCount(1, { timeout: 20_000 });
    const n = Number(/\((\d+)\)$/.exec(await offer.innerText())[1]);
    expect(n).toBeGreaterThan(0);
    await offer.click();
    await expect.poll(() => Object.fromEntries(new URL(page.url()).searchParams), q).toEqual(address);
    await expect(page.locator('.results-meta')).toContainText(new RegExp(`· ${n} listings|^${n} items? found`));
  }
  // Back returns to what was typed.
  await page.goBack();
  await expect(page).toHaveURL(/q=limited(\+|%20)lunar(\+|%20)over/);
  // Nothing for sale either way: no offer.
  await page.goto(`${JAR}/market?q=boots%20over%20999`);
  await expect(page.getByTestId('market-empty')).toBeVisible();
  await page.waitForTimeout(800);
  await expect(offer).toHaveCount(0);
});

test('Back to the whole market shows the whole market', async ({ page }) => {
  await page.goto(`${JAR}/market`);
  const meta = page.locator('.results-meta');
  await expect(meta).toContainText('items found', { timeout: 20_000 });
  const whole = await meta.innerText();
  await page.locator('.listing-grid .grid-card-link').first().click();
  await expect(page).toHaveURL(/\/item\/\d+$/);
  await page.locator('a[href^="/market?category="]').first().click();
  await expect(meta).toContainText(' in ');
  await page.goBack();
  await expect(page).toHaveURL(/\/item\/\d+$/);
  await page.goBack();
  await expect(meta).toHaveText(whole);
  expect(new URL(page.url()).search).toBe('');
  // Forward again: the category is back too.
  await page.goForward();
  await expect(page).toHaveURL(/\/item\/\d+$/);
  await page.goForward();
  await expect(meta).toContainText(' in ');
  await expect(page).toHaveURL(/\?category=\w+$/);
  // The Market link itself still keeps the filters on screen.
  const kept = new URL(page.url()).search;
  await page.evaluate(() => { const a = document.createElement('a'); a.href = '/market'; document.body.append(a); a.click(); a.remove(); });
  await expect.poll(() => new URL(page.url()).search).toBe(kept);
  await expect(meta).toContainText(' in ');
});

test('a shared Affordable link claims no filter for a signed-out visitor', async ({ page }) => {
  await page.goto(`${JAR}/market?aff=1&max=50`);
  await expect(page.locator('.active-filters')).toContainText('≤ $50', { timeout: 20_000 });
  await expect(page.locator('.active-filters')).not.toContainText('Affordable');
});

for (const q of ['sbox hoodie', 's&box hoodie']) {
  test(`"${q}" finds what "hoodie" does, on every page that searches`, async ({ page }) => {
    const typed = encodeURIComponent(q);
    // An old link to the front page's search lands on the market.
    await page.goto(`${JAR}/?q=${typed}`);
    await expect(page.locator('.listing-grid')).toContainText('Halloween Hoodie 2025', { timeout: 20_000 });
    await page.goto(`${JAR}/db?q=${typed}`);
    await expect(page.getByRole('link', { name: /Open Halloween Hoodie 2025 detail/ })).toBeVisible({ timeout: 20_000 });
    await page.goto(`${JAR}/market`);
    await page.getByRole('combobox', { name: /search/i }).first().fill(q);
    await expect(page.locator('#search-suggest-listbox')).toContainText('Halloween Hoodie 2025', { timeout: 20_000 });
  });
}

test('the Buy orders board drops the site name from a search too', async ({ page }) => {
  await page.route(/\/api\/buy-orders\/public/, (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(
    ['Wizard Hat', 'Halloween Hoodie 2025'].map((itemName, i) => ({ id: i + 1, itemId: i + 1, itemName, bestPrice: 5, orders: 1, quantity: 1, category: i ? 'Jackets' : 'Hats', rarity: 'Standard' }))) }));
  await page.goto(`${JAR}/market?view=buyorders&q=s%26box%20hoodie`);
  await expect(page.locator('main')).toContainText('Halloween Hoodie 2025', { timeout: 20_000 });
  await expect(page.locator('main').getByText('Wizard Hat')).toHaveCount(0);
});
