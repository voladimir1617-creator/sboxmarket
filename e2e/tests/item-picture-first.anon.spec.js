// @ts-check
const { test, expect } = require('@playwright/test');

/* The item page's picture used to wait for all of the page's code. The server now
   names it in the page head, and the loading frame draws it from there. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGNomLCAJMQwqmFUw/DVAACJy7AQku31YgAAAABJRU5ErkJggg==', 'base64');

// The frame can be redrawn between finding it and measuring it: measure again.
async function previewTop(page) {
  let box = null;
  await expect.poll(async () => { box = await page.locator('.modal-preview').boundingBox(); return !!box; }).toBe(true);
  return box.y;
}

test('the picture is up before the item page code arrives, from one address throughout', async ({ page }) => {
  const asked = [];
  await page.route(/economy\/image\//, (route) => {
    if (/\/1024x768$/.test(route.request().url())) asked.push(route.request().url());
    return route.fulfill({ body: PNG, contentType: 'image/png', headers: { 'cache-control': 'max-age=600' } });
  });
  let release;
  const held = new Promise((r) => { release = r; });
  await page.route(/\/js\/item-modal\.js/, async (route) => { await held; await route.continue(); });

  await page.goto('/item/4', { waitUntil: 'commit' });
  const early = page.getByTestId('item-skeleton').locator('.modal-preview .item-img.loaded');
  await expect(early).toBeVisible({ timeout: 15_000 });
  const src = await early.getAttribute('src');
  const top = await previewTop(page);

  release();
  await expect(page.getByTestId('item-skeleton')).toHaveCount(0, { timeout: 15_000 });
  const real = page.locator('.item-page .modal-preview .item-img');
  // The same picture, already shown: it does not fade in from nothing again.
  await expect(real).toHaveAttribute('src', src || '');
  await expect(real).toHaveClass(/loaded/);
  expect(Math.abs(await previewTop(page) - top)).toBeLessThanOrEqual(3);
  // Preload, loading frame and page all name one address, so a browser reuses
  // the first download. Not a count of requests: intercepting them can switch
  // the browser's cache off, and then every redraw asks again.
  expect([...new Set(asked)]).toHaveLength(1);
});

test('a loading frame for another item never borrows the first page\'s picture', async ({ page }) => {
  await page.route(/economy\/image\//, (route) => route.fulfill({ body: PNG, contentType: 'image/png' }));
  // An empty grid: the app knows nothing about item 12 until its own data comes.
  await page.route(/\/api\/listings\?/, (route) => route.fulfill({ json: [] }));
  await page.route(/\/api\/listings\/item\/12/, async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await page.goto('/item/4');
  await expect(page.locator('.item-page:not([aria-busy]) .modal-name')).toBeVisible({ timeout: 15_000 });
  await page.evaluate(() => {
    history.pushState({}, '', '/item/12');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByTestId('item-skeleton')).toBeVisible();
  await expect(page.getByTestId('item-skeleton').locator('.item-img')).toHaveCount(0);
  await expect(page.getByTestId('item-skeleton')).toHaveCount(0, { timeout: 15_000 });
});
