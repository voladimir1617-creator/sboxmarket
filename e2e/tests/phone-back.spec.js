// @ts-check
const { test, expect } = require('@playwright/test');
const { steady } = require('./steady');

// On a phone, Back with something open closes that and nothing else, and
// leaves the history as it was. Two kinds of browser: those with CloseWatcher
// (Chrome), where a Back that comes as a history move is called off, and those
// without (Safari, Firefox), where each open dialog is a step in the history.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const path = (page) => new URL(page.url()).pathname;
const dialog = (page) => page.getByRole('dialog', { name: /confirm purchase/i });
const question = (page) => page.locator('dialog.ask');

for (const steps of [true, false]) {
  test.describe(steps ? 'Back, browser without CloseWatcher' : 'Back, browser with CloseWatcher', () => {
    /** @type {string[]} */ let writes;
    /** @type {string} */ let item;
    test.beforeEach(async ({ page }) => {
      writes = [];
      page.on('request', (r) => { if (r.method() !== 'GET' && /\/(buy|purchase|checkout|trades|offers)/.test(r.url())) writes.push(r.url()); });
      await page.addInitScript((gone) => {
        try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
        if (gone) delete /** @type {any} */ (window).CloseWatcher;
      }, steps);
      const got = await (await page.request.get('/api/listings?limit=100')).json();
      const rows = Array.isArray(got) ? got : (got.items || got.content || got.listings);
      const one = rows.find((/** @type {any} */ l) => l.listingType !== 'AUCTION' && l.sellerUserId !== 1);
      item = `/item/${one.item?.id ?? one.itemId}`;
    });
    // A Back that is called off never "navigates", so Playwright stops waiting by itself.
    const back = (page) => page.goBack({ timeout: 1500 }).catch(() => null);
    const go = (page, to) => page.evaluate(async (t) => { (await import('/js/router.js')).navigate(t); }, to);
    const openItem = async (page) => {
      await page.goto('/market');
      await expect(page.locator('a[href^="/item/"]').first()).toBeVisible({ timeout: 15_000 });
      await go(page, item);
      await expect(page.locator('h1.modal-name')).toBeVisible({ timeout: 15_000 });
    };
    const openBuy = async (page) => {
      await page.getByRole('button', { name: /^buy now/i }).filter({ visible: true }).first().click();
      await expect(dialog(page)).toBeVisible();
      await page.waitForTimeout(200);
    };
    const ask = (page) => page.evaluate(async () => {
      const w = /** @type {any} */ (window);
      w.__answer = 'none';
      (await import('/js/ask.js')).askConfirm({ title: 'Sure?', confirmLabel: 'Yes', cancelLabel: 'No' }).then((v) => { w.__answer = v; });
    });
    const answer = (page) => page.evaluate(() => /** @type {any} */ (window).__answer);

    test('closes Confirm purchase, buys nothing, and the next Back leaves the item', async ({ page }) => {
      await openItem(page);
      await openBuy(page);
      await back(page);
      await expect(dialog(page)).toHaveCount(0);
      expect(path(page)).toBe(item);
      await page.waitForTimeout(400);
      await expect(dialog(page)).toHaveCount(0);
      expect(writes).toEqual([]);
      // And again: opening it a second time changes nothing.
      await openBuy(page);
      await back(page);
      await expect(dialog(page)).toHaveCount(0);
      await page.waitForTimeout(300);
      await back(page);
      await expect(page).toHaveURL(/\/market$/);
    });

    test('closed by its own button, one Back still leaves, and Forward returns', async ({ page }) => {
      await openItem(page);
      await openBuy(page);
      await dialog(page).getByRole('button', { name: /cancel|not yet|go back/i }).first().click();
      await expect(dialog(page)).toHaveCount(0);
      await page.waitForTimeout(400);
      expect(path(page)).toBe(item);
      await back(page);
      await expect(page).toHaveURL(/\/market$/);
      await page.goForward();
      await expect(page.locator('h1.modal-name')).toBeVisible();
      expect(path(page)).toBe(item);
      // Nothing more ahead that would reopen or trap.
      await page.goForward({ timeout: 1500 }).catch(() => null);
      await page.waitForTimeout(400);
      expect(path(page)).toBe(item);
      await expect(dialog(page)).toHaveCount(0);
      await back(page);
      await expect(page).toHaveURL(/\/market$/);
    });

    test('a question over a dialog: each Back closes one, and answers no', async ({ page }) => {
      await openItem(page);
      await openBuy(page);
      await ask(page);
      await expect(question(page)).toBeVisible();
      await page.waitForTimeout(200);
      await back(page);
      await expect(question(page)).toHaveCount(0);
      expect(await answer(page)).toBe(false);
      await expect(dialog(page)).toBeVisible();
      await page.waitForTimeout(400);
      await back(page);
      await expect(dialog(page)).toHaveCount(0);
      expect(path(page)).toBe(item);
      expect(writes).toEqual([]);
      await page.waitForTimeout(400);
      await back(page);
      await expect(page).toHaveURL(/\/market$/);
    });

    test('a page opened from inside dialogs: Back returns to the item, and once more leaves it', async ({ page }) => {
      await openItem(page);
      await openBuy(page);
      await ask(page);
      await expect(question(page)).toBeVisible();
      await page.waitForTimeout(200);
      await go(page, '/faq');
      await expect(page).toHaveURL(/\/faq$/);
      await expect(question(page)).toHaveCount(0);
      await expect(dialog(page)).toHaveCount(0);
      await page.waitForTimeout(400);
      await back(page);
      await expect(page.locator('h1.modal-name')).toBeVisible();
      expect(path(page)).toBe(item);
      await expect(dialog(page)).toHaveCount(0);
      await page.waitForTimeout(400);
      await back(page);
      await expect(page).toHaveURL(/\/market$/);
    });

    test('filters set in the sheet stay in the address when Back closes it', async ({ page }) => {
      await page.goto('/faq');
      await go(page, '/market');
      await page.getByRole('button', { name: 'Open filters' }).click({ timeout: 15_000 });
      const sheet = page.locator('aside.sidebar.mobile-drawer-open');
      await expect(sheet).toBeVisible();
      await page.waitForTimeout(200);
      await sheet.getByRole('spinbutton').or(sheet.locator('input[inputmode="decimal"]')).first().fill('2');
      await expect(page).toHaveURL(/\/market\?/);
      const url = page.url();
      await page.waitForTimeout(500);
      await back(page);
      await expect(sheet).toHaveCount(0);
      await page.waitForTimeout(400);
      expect(page.url()).toBe(url);
      await back(page);
      await expect(page).toHaveURL(/\/faq$/);
    });

    test('a reload with a dialog open leaves no dead Back', async ({ page }) => {
      await openItem(page);
      await openBuy(page);
      await page.reload();
      await expect(page.locator('h1.modal-name')).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(400);
      await expect(dialog(page)).toHaveCount(0);
      await back(page);
      await expect(page).toHaveURL(/\/market$/);
    });
  });
}

// Back to an item page while its parts arrive in the worst order: the rails
// first, what stands above them after.
test('Back to an item keeps the card where it was when the sales above it arrive last', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  let returning = false;
  const late = (/** @type {number} */ ms) => async (/** @type {import('@playwright/test').Route} */ r) => {
    if (returning) await new Promise((ok) => setTimeout(ok, ms));
    await r.continue().catch(() => {});
  };
  const sales = Array.from({ length: 5 }, (_, i) => ({ listingId: 900 + i, price: 5 + i, soldAt: Date.now() - (i + 1) * 86_400_000 }));
  await page.route('**/api/items/9/recent-sales*', async (r) => {
    if (returning) await new Promise((ok) => setTimeout(ok, 1800));
    await r.fulfill({ json: sales }).catch(() => {});
  });
  await page.route('**/api/buy-orders/**', late(1200));
  await page.goto('/item/9');
  const card = page.getByTestId('similar-offers').locator('a.similar-card').first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await steady(page);
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const before = (await card.boundingBox())?.y ?? 0;
  await card.click();
  await expect(page).not.toHaveURL(/\/item\/9$/);
  await expect(page.locator('h1.modal-name')).toBeVisible();
  returning = true;
  await page.goBack();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(3000);
  expect(Math.abs(((await card.boundingBox())?.y ?? 9999) - before)).toBeLessThan(6);
});
