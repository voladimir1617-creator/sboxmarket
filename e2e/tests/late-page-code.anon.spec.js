// @ts-check
const { test, expect } = require('@playwright/test');

// The code for the wallet, sell, item and other pages arrives after the first
// screen. These cover what the visitor sees when it is late or never comes.
const PAGE_CODE = /\/js\/modals\.js/;

for (const [path, ready] of [['/db', /^Database/], ['/faq', /./]]) {
  test(`${path}: a failed page-code download shows Retry, and Retry opens the page`, async ({ page }) => {
    let broken = true;
    await page.route(PAGE_CODE, r => (broken ? r.abort() : r.continue()));
    await page.goto(path);
    const dialog = page.getByRole('dialog', { name: 'Page failed to load' });
    await expect(dialog).toBeVisible();

    // Still down: Retry comes back to the same message, not a blank page.
    await dialog.getByRole('button', { name: 'Retry' }).click();
    await expect(dialog).toBeVisible();

    broken = false;
    await dialog.getByRole('button', { name: 'Retry' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('page-skeleton')).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1 }).filter({ hasText: ready }).first()).toBeVisible();
  });
}

test('Retry opens the page in a browser that remembers a failed download', async ({ page }) => {
  // Such a browser fails every import() of that file until the page is reloaded.
  let opened = 0;
  page.on('framenavigated', f => { if (f === page.mainFrame()) opened++; });
  await page.route(PAGE_CODE, r => (opened < 2 ? r.abort() : r.continue()));
  await page.goto('/db');
  await page.getByRole('dialog', { name: 'Page failed to load' }).getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByRole('heading', { level: 1 }).filter({ hasText: /^Database/ }).first()).toBeVisible({ timeout: 20_000 });
  expect(opened).toBe(2);
});

test('a page whose code is slow shows a loading frame, not an empty page', async ({ page }) => {
  let release;
  const held = new Promise(ok => { release = ok; });
  await page.route(PAGE_CODE, async r => { await held; await r.continue(); });
  await page.goto('/db');
  await expect(page.getByTestId('page-skeleton')).toBeVisible();
  release();
  await expect(page.getByTestId('page-skeleton')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
});

test('the page code waits for the first pictures, and a tap does not wait for them', async ({ page }) => {
  let release;
  const held = new Promise(ok => { release = ok; });
  await page.route(/steamcommunity-a\.akamaihd\.net/, async r => { await held; await r.abort(); });
  let asked = 0;
  page.on('request', r => { if (PAGE_CODE.test(r.url())) asked++; });
  await page.goto('/market');
  const card = page.locator('a[href^="/item/"]').filter({ has: page.locator('img.item-img') }).first();
  await card.waitFor();
  await page.waitForTimeout(800);
  expect(asked).toBe(0);
  await card.evaluate(a => a.click());
  await expect(page.locator('.item-page h1')).toBeVisible();
  expect(asked).toBe(1);
  release();
});

test('the market reads its first listings once', async ({ page }) => {
  let reads = 0;
  page.on('request', r => { if (r.url().endsWith('/api/listings?sort=price_desc')) reads++; });
  await page.goto('/market');
  await page.locator('a[href^="/item/"]').first().waitFor();
  expect(reads).toBe(1);
});
