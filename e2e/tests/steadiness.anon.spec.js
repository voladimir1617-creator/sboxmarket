// @ts-check
const { test, expect } = require('@playwright/test');
const { gate } = require('./steady');

// Public pages that used to jump as their data arrived. Each test holds the
// data back, notes where something below sits at first paint, lets the data
// in, and checks it has not moved.
const hold = (page, re, ms = 1500) => page.route(re, async (route) => {
  await new Promise((r) => setTimeout(r, ms));
  await route.continue();
});
const top = (loc) => loc.evaluate((e) => e.getBoundingClientRect().top);

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  // The featured strip used to be inserted above the "how trades work"
  // tiles when listings arrived, pushing them down 460px.
  test('home keeps the featured strip\'s place while listings load', async ({ page }) => {
    await hold(page, /\/api\/listings(\/featured)?(\?|$)/);
    await page.goto('/');
    const tiles = page.locator('.csfloat-home-tiles');
    await expect(tiles).toBeVisible({ timeout: 15_000 });
    const before = await top(tiles);
    await expect(page.locator('.csfloat-home-preview-tail')).toBeVisible({ timeout: 10_000 });
    expect(Math.abs((await top(tiles)) - before)).toBeLessThan(2);
  });

  // The strip fills from whichever of two reads lands first. With the full
  // list first, two copies of one skin clashed and their cards stayed behind
  // when the featured ones came: 8 cards, a row too many, 339px lower.
  test('home strip keeps six cards when the featured read lands last', async ({ page }) => {
    let featured = false;
    await page.route(/\/api\/listings\?.*limit=8/, async (route) => {
      await new Promise((r) => setTimeout(r, 2500));
      await route.continue();
      featured = true;
    });
    await page.goto('/');
    const cards = page.locator('.csfloat-home-preview .grid-card');
    await expect(cards).toHaveCount(6, { timeout: 15_000 });
    const before = await top(page.locator('.csfloat-home-tiles'));
    expect(featured, 'the full list came first').toBe(false);
    await expect.poll(() => featured, { timeout: 10_000 }).toBe(true);
    await page.waitForTimeout(500);
    await expect(cards).toHaveCount(6);
    expect(Math.abs((await top(page.locator('.csfloat-home-tiles'))) - before)).toBeLessThan(2);
  });
});

// A bar of sales used to be inserted above the market when recent sales
// arrived, dropping the whole page 32px. Recent sales now sit under the grid,
// so the toolbar and listings must stay put when they load.
test('the market stays put while recent sales load', async ({ page }) => {
  await hold(page, /\/api\/listings\/recent-sales/);
  await page.goto('/market');
  const main = page.locator('main#main');
  await expect(main).toBeVisible({ timeout: 15_000 });
  const before = await top(main);
  await expect(page.locator('.ticker-item').first()).toBeAttached({ timeout: 10_000 });
  expect(Math.abs((await top(main)) - before)).toBeLessThan(2);
});

// The seller card on an item page grew from one line to its figures and
// note when the trade record arrived, pushing the price and buttons 78px.
test('item page keeps the seller card\'s size while the trade record loads', async ({ page }) => {
  await hold(page, /\/api\/sellers\/trust/);
  await page.goto('/item/1');
  const card = page.getByTestId('seller-trust');
  await expect(card).toBeVisible({ timeout: 15_000 });
  const before = (await card.boundingBox())?.height || 0;
  await expect(card.locator('[data-stat="completed"] .seller-trust-val')).toHaveText(/\d/, { timeout: 10_000 });
  const after = (await card.boundingBox())?.height || 0;
  expect(Math.abs(after - before)).toBeLessThan(2);
});

test('the front window does not swap its items when its own read lands last', async ({ page }) => {
  const showcase = gate();
  await page.route(/showcase=true/, async (r) => { await showcase.wait; await r.continue(); });
  await page.goto('/');
  const names = page.locator('.hero-window .hero-tag');
  await expect(page.locator('.csfloat-home-preview-row .grid-card').first()).toBeVisible({ timeout: 20_000 });
  expect(await names.count(), 'the full list came first').toBe(0);
  showcase.open();
  await expect(names.first()).toBeVisible({ timeout: 10_000 });
  const first = await names.allTextContents();
  await page.waitForTimeout(800);
  expect(await names.allTextContents()).toEqual(first);
});

test('the bids landing late do not push the rest of an auction down', async ({ page, request }) => {
  const rows = await (await request.get('/api/listings?limit=100')).json();
  const fixed = new Set(rows.filter((l) => l.listingType === 'BUY_NOW').map((l) => l.item.id));
  const lot = rows.find((l) => l.listingType === 'AUCTION' && l.bidCount > 0 && !fixed.has(l.item.id));
  expect(lot).toBeTruthy();
  let letGo = () => {};
  const held = new Promise((r) => { letGo = () => r(undefined); });
  await page.route(/\/api\/bids\/listing\//, async (r) => { await held; await r.continue(); });
  await page.goto('/item/' + lot.item.id);
  const form = page.locator('.auction-bid-form');
  const tools = page.locator('.item-tools');
  await expect(page.getByTestId('bids-to-come')).toBeAttached({ timeout: 20_000 });
  await page.waitForTimeout(1500);
  const before = [(await form.boundingBox())?.y, (await tools.boundingBox())?.y];
  letGo();
  await expect(page.locator('.auction-history')).toBeVisible();
  expect([(await form.boundingBox())?.y, (await tools.boundingBox())?.y]).toEqual(before);
});
