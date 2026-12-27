// @ts-check
const { test, expect } = require('@playwright/test');

// A phone on a weak signal: one request is lost, or the signal goes and comes
// back. Each of these used to leave a broken page until the visitor acted.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGNomLCAJMQwqmFUw/DVAACJy7AQku31YgAAAABJRU5ErkJggg==', 'base64');

/** Loses the first request for each address that matches, and counts them all. */
async function loseOnce(page, match) {
  const asked = {};
  await page.route(match, (r) => {
    const path = new URL(r.request().url()).pathname;
    asked[path] = (asked[path] || 0) + 1;
    return asked[path] === 1 ? r.abort('connectionreset') : r.continue();
  });
  return asked;
}

test('a stylesheet lost once is fetched again before the app is drawn', async ({ page }) => {
  await page.addInitScript(() => {
    // Was the app ever on screen without the site's styles?
    new MutationObserver(() => {
      const app = document.querySelector('.site-root');
      if (app && !getComputedStyle(document.documentElement).getPropertyValue('--s-4')) document.documentElement.dataset.bare = '1';
    }).observe(document, { childList: true, subtree: true });
  });
  const asked = await loseOnce(page, /\/css\/(design|sell)\.css/);
  await page.goto('/market');
  await expect(page.locator('.grid-card').first()).toBeVisible({ timeout: 15_000 });
  expect(asked).toEqual({ '/css/design.css': 2, '/css/sell.css': 2 });
  expect(await page.evaluate(() => [...document.querySelectorAll('link[rel="stylesheet"]')].every((l) => l.sheet?.cssRules.length))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.dataset.bare)).toBeUndefined();
});

test('a stylesheet that never comes does not keep the page from opening', async ({ page }) => {
  await page.route(/\/css\/staff\.css/, (r) => r.abort());
  await page.goto('/market');
  await expect(page.locator('.grid-card').first()).toBeVisible({ timeout: 20_000 });
});

for (const [path, read, ready] of [
  ['/market', /\/api\/listings\?/, '.grid-card'],
  ['/item/4', /\/api\/(items\/4|listings\/item\/4)$/, '.item-page h1.modal-name'],
  ['/stall/1', /\/api\/listings\/stall\/1$/, '.grid-card']
]) {
  test(`${path}: a read lost once is asked again, with no error in between`, async ({ page }) => {
    await page.addInitScript(() => {
      new MutationObserver(() => {
        if (/Couldn.t load/.test(document.querySelector('#main')?.textContent || '')) document.documentElement.dataset.failed = '1';
      }).observe(document, { childList: true, subtree: true });
    });
    const asked = await loseOnce(page, read);
    await page.goto(path);
    await expect(page.locator(ready).first()).toBeVisible({ timeout: 15_000 });
    expect(Object.values(asked).some((n) => n > 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.dataset.failed)).toBeUndefined();
  });
}

test('a write lost on the way is never sent again', async ({ page }) => {
  await page.goto('/faq');
  let sent = 0;
  await page.route('**/api/support/tickets', (r) => { sent++; return r.abort('connectionreset'); });
  await page.evaluate(() => fetch('/api/support/tickets', { method: 'POST' }).catch(() => {}));
  await page.waitForTimeout(1500);
  expect(sent).toBe(1);
});

test('page code lost once is fetched again under another address', async ({ page }) => {
  // A browser that remembers a failed import() by its address (Chrome 149)
  // never asks for the first address again.
  const asked = [];
  await page.route(/\/js\/modals\.js/, (r) => {
    const url = r.request().url();
    asked.push(url);
    return url === asked[0] ? r.abort('connectionreset') : r.continue();
  });
  await page.goto('/faq');
  await expect(page.locator('#main h1').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('dialog', { name: 'Page failed to load' })).toHaveCount(0);
  expect(new Set(asked).size).toBe(2);
});

test('pictures lost while the signal was gone come back with it', async ({ page, context }) => {
  let gone = true;
  await page.route(/steamcommunity-a\.akamaihd\.net/, (r) => (gone ? r.abort('internetdisconnected') : r.fulfill({ contentType: 'image/png', body: PNG })));
  await page.goto('/market');
  const card = page.locator('.grid-card').first();
  await expect(card.locator('.item-poster')).toBeVisible({ timeout: 15_000 });
  // Past the looks it takes by itself, so only the returning signal helps.
  await page.waitForTimeout(11_000);
  await expect(card.locator('.item-poster')).toBeVisible();
  await context.setOffline(true);
  gone = false;
  await context.setOffline(false);
  await expect(card.locator('img.item-img.loaded')).toBeVisible({ timeout: 6000 });
});

test('a picture lost once comes back by itself', async ({ page }) => {
  const seen = new Set();
  await page.route(/steamcommunity-a\.akamaihd\.net/, (r) => {
    const url = r.request().url();
    if (seen.has(url) || /\/96x96$/.test(url)) return r.fulfill({ contentType: 'image/png', body: PNG });
    seen.add(url);
    return r.abort('connectionreset');
  });
  await page.goto('/market');
  await expect(page.locator('.grid-card').first().locator('img.item-img.loaded')).toBeVisible({ timeout: 15_000 });
});
