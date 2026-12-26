// What the front page shows before the app's code has arrived.
const { test, expect } = require('@playwright/test');

test('the front page opens with its headline and pictures, and the app takes over in place', async ({ page, request }) => {
  // The server notes the pictures when the listings answer this read.
  const { items } = await (await request.get('/api/listings?sort=price_desc&limit=8&showcase=true')).json();
  expect(items.length).toBeGreaterThanOrEqual(3);

  const asked = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGNkSGEgCTCRpnxUw6iGoaMBAMdYAN9VpaXaAAAAAElFTkSuQmCC', 'base64');
  await page.route('**/economy/image/**', r => { asked.push(r.request().url()); return r.fulfill({ contentType: 'image/png', body: png }); });
  let release;
  const held = new Promise(r => { release = r; });
  await page.route(u => u.pathname === '/js/app.js', async r => { await held; await r.continue(); });
  await page.goto('/', { waitUntil: 'commit' });

  const title = page.locator('.csfloat-home-hero-title');
  const pictures = page.locator('.hero-window .item-img');
  await expect(title).toHaveText('Buy & Sell s&box Skins');
  await expect(pictures).toHaveCount(3);
  await expect(page.locator('.boot-skel')).toBeVisible();
  // A name or price from here could be out of date: they come with the listings.
  await expect(page.locator('.hero-window')).toHaveText('');
  const srcs = await pictures.evaluateAll(els => els.map(e => e.getAttribute('src')));
  const shopWindow = page.locator('.hero-window');
  const before = await shopWindow.boundingBox();

  release();
  await expect(page.locator('.boot-skel')).toHaveCount(0);
  await expect(page.locator('.csfloat-home-hero-feature-price')).toHaveCount(3);
  expect(await pictures.evaluateAll(els => els.map(e => e.getAttribute('src')))).toEqual(srcs);
  const after = await shopWindow.boundingBox();
  expect(Math.abs(after.y - before.y)).toBeLessThan(2);
  expect(Math.abs(after.height - before.height)).toBeLessThan(2);
  // The same picture in one size only, not one for the page and one for the app.
  for (const src of srcs) {
    const base = src.replace(/\/\d+x\d+$/, '');
    const sizes = new Set(asked.filter(u => u.startsWith(base + '/')).map(u => u.slice(base.length)));
    expect(sizes.size, [...sizes].join(' ')).toBeLessThanOrEqual(2); // the card strip below may ask for its own
  }
});
