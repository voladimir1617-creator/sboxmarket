// @ts-check
const { test, expect } = require('@playwright/test');

/* The first cards' pictures are named in the page head for phones and fetched as
   soon as app.js is in, before it has run. The head and the cards must pick the same size at every sharpness, or each loads twice. */
// As large as asked for: ItemImage takes a tiny answer for a missing picture.
const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512"/></svg>';

for (const path of ['/market', '/stall/2']) {
  for (const [width, dpr] of [[390, 2.6], [360, 2], [412, 1.75]]) {
    test(`${path} asks for its first pictures as soon as app.js is in, in one size at ${width}px x${dpr}`, async ({ browser }) => {
      const ctx = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: dpr, isMobile: true, hasTouch: true });
      const page = await ctx.newPage();
      const asked = [];
      await page.route(/economy\/image\//, (r) => { asked.push(r.request().url()); return r.fulfill({ body: PICTURE, contentType: 'image/svg+xml', headers: { 'cache-control': 'max-age=600' } }); });
      // The server notes the market's first cards when that list is read.
      await page.request.get('/api/listings?sort=price_desc');
      // app.js arrives, but a file it imports is held back, so it cannot run.
      let release, inYet = false;
      const held = new Promise((ok) => { release = ok; });
      await page.route(/\/js\/cards\.js/, async (r) => { await held; await r.continue(); });
      await page.route(/\/js\/app\.js/, async (r) => { await new Promise((ok) => setTimeout(ok, 500)); inYet = asked.length === 0; await r.continue(); });
      await page.goto(path, { waitUntil: 'commit' });
      await expect.poll(() => new Set(asked).size, { timeout: 15_000 }).toBe(2);
      expect(inYet).toBe(true); // never in app.js's way
      const early = [...new Set(asked)];
      release();
      const cards = page.locator('.listing-grid .grid-thumb .item-img');
      await expect(cards.nth(1)).toHaveClass(/loaded/, { timeout: 20_000 });
      const drawn = await cards.evaluateAll((all) => all.slice(0, 2).map((i) => i.currentSrc));
      expect(drawn.sort()).toEqual(early.sort());
      await ctx.close();
    });
  }
}
