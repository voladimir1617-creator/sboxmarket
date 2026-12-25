// @ts-check
const { test, expect } = require('@playwright/test');

// Phone sheets and cards, signed in: what is open must close on Android's Back
// button, its buttons must sit on its lower edge, and a page must not jump
// when late figures arrive.
test.use({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });

const top = (loc) => loc.evaluate((e) => Math.round(e.getBoundingClientRect().top + window.scrollY));

const PAYOUTS = {
  available: 120, held: 0, onBids: 0, heldNextFreeAt: null,
  pending: { amount: 0, count: 0 }, onHold: { amount: 0, count: 0 },
  inFlight: { amount: 0, count: 0 }, paidOut: { amount: 0, count: 0 },
  nextReleaseAt: null, live: false, cashoutReady: true, frozen: false, history: [],
};
const DAY = 86_400_000;
const CASES = {
  'nothing yet': { available: 0 },
  'money waiting': { held: 1234.56 },
  'money waiting and on bids': { held: 1234.56, onBids: 250.5 },
  'all of it waiting': { available: 0, held: 1234.56, heldNextFreeAt: Date.now() + 8 * DAY },
  'sales pending and on hold': { available: 0, pending: { amount: 1234.56, count: 12 }, onHold: { amount: 99.99, count: 1 }, nextReleaseAt: Date.now() + 3 * DAY },
};

for (const [name, figures] of Object.entries(CASES)) {
  test(`My Stall's tools stay put when the payouts arrive: ${name}`, async ({ page }) => {
    let release = () => {};
    const held = new Promise((r) => { release = () => r(undefined); });
    await page.route(/\/api\/wallet\/payouts/, async (route) => {
      await held;
      await route.fulfill({ json: { ...PAYOUTS, ...figures } });
    });
    await page.goto('/me/stall');
    const toolbar = page.locator('.stall-toolbar');
    const card = page.getByTestId('seller-payouts');
    await expect(toolbar).toBeVisible({ timeout: 15_000 });
    await expect(card).toHaveAttribute('aria-busy', 'true');
    await page.evaluate(() => document.fonts.ready);
    const before = await top(toolbar);
    release();
    await expect(card).not.toHaveAttribute('aria-busy', 'true');
    expect(await top(toolbar)).toBe(before);
  });
}

test('My Stall keeps the room of the payout history it showed last time', async ({ page }) => {
  const row = (id) => ({ id, status: 'COMPLETED', amount: 10, createdAt: Date.now() - id * DAY });
  let wait = 0;
  await page.route(/\/api\/wallet\/payouts/, async (route) => {
    await new Promise((r) => setTimeout(r, wait));
    await route.fulfill({ json: { ...PAYOUTS, paidOut: { amount: 50, count: 5 }, history: [1, 2, 3, 4, 5].map(row) } });
  });
  await page.goto('/me/stall');
  await expect(page.getByRole('button', { name: 'Show all 5' })).toBeVisible({ timeout: 15_000 });
  wait = 2000;
  await page.reload();
  const toolbar = page.locator('.stall-toolbar');
  await expect(toolbar).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('seller-payouts')).toHaveAttribute('aria-busy', 'true');
  await page.evaluate(() => document.fonts.ready);
  const before = await top(toolbar);
  await expect(page.getByRole('button', { name: 'Show all 5' })).toBeVisible({ timeout: 10_000 });
  expect(await top(toolbar)).toBe(before);
});

test('My Stall with two listings gives each row the full width', async ({ page }) => {
  await page.route(/\/api\/listings\/my-stall(\?|$)/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({ response: res, json: Array.isArray(body) ? body.slice(0, 2) : body });
  });
  await page.goto('/me/stall');
  await expect(page.locator('.stall-row')).toHaveCount(2, { timeout: 15_000 });
  for (const w of await page.locator('.stall-row').evaluateAll((l) => l.map((e) => e.getBoundingClientRect().width))) {
    expect(w).toBeGreaterThan(320);
  }
});

// Playwright cannot press Android's Back button, so the browser's own object
// for it is replaced by one the test can fire.
test.describe('Android Back', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      const w = /** @type {any} */ (window);
      w.__open = [];
      w.CloseWatcher = class {
        constructor() { this.onclose = null; w.__open.push(this); }
        destroy() { w.__open = w.__open.filter((x) => x !== this); }
      };
      w.__back = () => { const top = w.__open.pop(); if (top) top.onclose(); return !!top; };
    });
  });
  const back = (page) => page.evaluate(() => /** @type {any} */ (window).__back());

  test('closes the filter sheet and the account menu, not the market', async ({ page }) => {
    await page.goto('/market');
    await page.getByRole('button', { name: 'Open filters' }).click();
    const sheet = page.locator('aside.sidebar.mobile-drawer-open');
    await expect(sheet).toBeVisible();
    expect(await back(page)).toBe(true);
    await expect(sheet).toHaveCount(0);
    await page.locator('.user-chip').click();
    await expect(page.locator('.user-menu')).toBeVisible();
    expect(await back(page)).toBe(true);
    await expect(page.locator('.user-menu')).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe('/market');
    // Nothing open: Back is the browser's again.
    expect(await back(page)).toBe(false);
  });

  test('closes one sheet at a time on My Stall', async ({ page }) => {
    await page.goto('/me/stall');
    await page.getByRole('button', { name: 'Bulk price adjust' }).click({ timeout: 15_000 });
    const sheet = page.getByRole('dialog', { name: 'Bulk price adjust' });
    await expect(sheet).toBeVisible();
    expect(await back(page)).toBe(true);
    await expect(sheet).toHaveCount(0);
    await expect(page.locator('.stall-toolbar')).toBeVisible();
    expect(await back(page)).toBe(false);
  });
});

test('a tall sheet keeps its buttons on its lower edge, nothing showing under them', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 340 });
  await page.goto('/me/stall');
  await page.getByRole('button', { name: 'Bulk price adjust' }).click({ timeout: 15_000 });
  const gap = await page.getByRole('dialog', { name: 'Bulk price adjust' }).evaluate((d) => {
    const bar = d.querySelector('.dk-actions');
    return { scrolls: d.scrollHeight > d.clientHeight, gap: Math.round(d.getBoundingClientRect().bottom - (bar ? bar.getBoundingClientRect().bottom : 0)) };
  });
  expect(gap.scrolls).toBe(true);
  expect(gap.gap).toBeLessThanOrEqual(1);
});

test('quick bid amounts fit inside their buttons', async ({ page }) => {
  const rows = await (await page.request.get('/api/listings?limit=100')).json();
  const list = Array.isArray(rows) ? rows : (rows.items || rows.content || rows.listings);
  const auction = list.find((l) => l.listingType === 'AUCTION' && l.sellerUserId !== 1);
  await page.goto(`/item/${auction.item?.id ?? auction.itemId}`);
  const chips = page.locator('.auction-bid-form .price-suggest-chip');
  await expect(chips.first()).toBeVisible({ timeout: 15_000 });
  const spill = await chips.evaluateAll((l) => l.filter((e) => e.scrollWidth > e.clientWidth + 1).length);
  expect(spill).toBe(0);
});

test('Profile rows stay put when the profile arrives', async ({ page }) => {
  let release = () => {};
  const held = new Promise((r) => { release = () => r(undefined); });
  await page.route(/\/api\/profile\/me/, async (route) => { await held; await route.continue(); });
  await page.goto('/profile');
  const row = page.getByText('Display Name', { exact: true });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready);
  const before = await top(row);
  release();
  await expect(page.getByText(/steps complete/)).toBeVisible();
  expect(await top(row)).toBe(before);
});
