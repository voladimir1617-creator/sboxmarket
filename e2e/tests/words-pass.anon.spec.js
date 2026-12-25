// @ts-check
const { test, expect } = require('@playwright/test');

// Words and numbers a customer acts on: one currency per form, no names in an
// auction, a missing loadout said as missing, and pages that say what is true.

const base = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const eur = (page) => page.addInitScript(() => {
  localStorage.setItem('sb_currency', 'EUR');
  localStorage.setItem('sb_cookie_consent', 'all');
});
const login = (page, id) => page.request.get(`${base}/api/auth/steam/dev-login?userId=${id}&next=/`);
const noWrites = (page) => page.route('**/api/**', (r) => (r.request().method() === 'GET' ? r.fallback() : r.fulfill(json({}))));
const euros = (text) => Number((text.match(/€([\d,]+\.\d\d)/) || [])[1]?.replace(/,/g, ''));

test.describe('market price filter in the currency shown', () => {
  test('a €5 maximum keeps every card at €5.00 or less, and asks the server in dollars', async ({ page }) => {
    await eur(page);
    await page.goto('/market');
    await expect(page.locator('.grid-card').first()).toBeVisible({ timeout: 20_000 });
    const asked = page.waitForRequest((r) => /\/api\/listings\?.*maxPrice=/.test(r.url()));
    const max = page.getByRole('textbox', { name: 'Maximum price filter (EUR)' });
    await max.fill('5');
    await max.press('Enter');
    const usd = Number(new URL((await asked).url()).searchParams.get('maxPrice'));
    expect(usd).toBeGreaterThan(5);
    await expect(page.getByRole('button', { name: /^Remove maximum price filter €5(\.00)?$/ })).toBeVisible();
    await expect.poll(async () => {
      const prices = (await page.locator('.grid-card .grid-price').allInnerTexts()).map(euros);
      return prices.length > 0 && prices.every((p) => p <= 5);
    }).toBe(true);
    await page.reload();
    await expect(max).toHaveValue(/^5(\.00)?$/, { timeout: 20_000 });
  });
});

test('the item page says what a converted price costs in dollars', async ({ page }) => {
  await eur(page);
  await page.goto('/item/12');
  await expect(page.getByTestId('item-price-approx')).toHaveText(/^approx\. You pay \$\d+\.\d\d USD\.$/, { timeout: 20_000 });
});

test.describe('deposit page', () => {
  test('is in US dollars, with the viewer\'s currency marked approx.', async ({ page }) => {
    await eur(page);
    await login(page, 2);
    await noWrites(page);
    await page.goto('/wallet');
    const amount = page.getByRole('textbox', { name: 'Deposit amount' });
    await amount.fill('25', { timeout: 20_000 });
    const main = page.getByRole('dialog', { name: 'Wallet' });
    await expect(main).toContainText(/US dollars · approx\. €/);
    await expect(main).toContainText(/approx\. €\d/);
    // Every euro figure on the page is one of the marked ones.
    const text = await main.innerText();
    expect((text.match(/€\d/g) || []).length).toBe((text.match(/approx\. €\d/g) || []).length);
  });

  test('a ledger that did not load says so, and Retry brings it back', async ({ page }) => {
    await login(page, 2);
    await noWrites(page);
    let down = true;
    await page.route('**/api/wallet/transactions**', (r) => (down ? r.fulfill(json({ message: 'boom' }, 500)) : r.fallback()));
    await page.goto('/profile/transactions');
    await expect(page.getByText('Couldn’t load your transactions')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/No transactions yet/)).toHaveCount(0);
    down = false;
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByText('Couldn’t load your transactions')).toHaveCount(0);
  });
});

test.describe('auctions name nobody', () => {
  test('no public listing or bid history carries the leading bidder', async ({ request }) => {
    const res = await request.get(`${base}/api/listings?limit=100`);
    const body = await res.json();
    const rows = Array.isArray(body) ? body : body.items;
    expect(rows.length).toBeGreaterThan(0);
    for (const l of rows) {
      expect(l).not.toHaveProperty('currentBidderName');
      expect(l).not.toHaveProperty('currentBidderId');
      // Counter-Strike wear words mean nothing for s&box items.
      expect(l.condition || '').toBe('');
    }
    for (const l of rows.filter((x) => x.listingType === 'AUCTION').slice(0, 5)) {
      const bids = await (await request.get(`${base}/api/bids/listing/${l.id}`)).json();
      for (const b of Array.isArray(bids) ? bids : bids.items || []) expect(b.bidderName).toMatch(/^Bidder #\d+$/);
    }
  });
});

test.describe('trades page', () => {
  test('shows that the seller sent the item without a reload', async ({ page }) => {
    await page.clock.install();
    await login(page, 2);
    await noWrites(page);
    let state = 'PENDING_SELLER_SEND';
    await page.route('**/api/trades**', (r) => (new URL(r.request().url()).pathname === '/api/trades'
      ? r.fulfill(json([{ id: 7001, state, buyerUserId: 2, sellerUserId: 3, price: 5, itemName: 'Refresh Hat',
        createdAt: Date.now(), updatedAt: Date.now(), item: { id: 1, name: 'Refresh Hat' } }]))
      : r.fallback()));
    await page.goto('/profile/trades');
    await expect(page.getByText('Refresh Hat').first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: /^Confirm receipt/ })).toHaveCount(0);
    state = 'PENDING_BUYER_CONFIRM';
    await page.clock.runFor(11_000);
    await expect(page.getByRole('button', { name: /^Confirm receipt/ })).toBeVisible();
  });
});

test.describe('pages that say what is true', () => {
  test('an unknown loadout is not found, and no other loadout stands in for it', async ({ page }) => {
    await page.goto('/loadout/999999');
    await expect(page.getByRole('heading', { name: 'Loadout not found' })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.loadout-grid')).toHaveCount(0);
  });

  test('no demo loadout holds one item twice', async ({ request }) => {
    for (const id of [1, 2, 3, 4, 5]) {
      const d = await (await request.get(`${base}/api/loadouts/${id}`)).json();
      const items = (d.slots || []).map((s) => s.itemId).filter(Boolean);
      expect(new Set(items).size, `loadout ${id}`).toBe(items.length);
    }
  });

  test('the changelog is for customers', async ({ page }) => {
    await page.goto(`${base}/changelog.html`);
    await expect(page.locator('.changelog-entry').first()).toContainText('December 2026');
    await expect(page.locator('main')).not.toContainText(/localhost|\/api\/|csfloat|Hibernate|Flyway|CSRF|Controller|SECURITY/i);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(wide).toBeLessThanOrEqual(0);
  });

  test('an offer form that was not sent is closed, not cancelled', async ({ page }) => {
    await login(page, 3);
    await noWrites(page);
    const body = await (await page.request.get(`${base}/api/listings?limit=100`)).json();
    const l = (Array.isArray(body) ? body : body.items).find((x) => x.listingType !== 'AUCTION' && x.sellerUserId && x.sellerUserId !== 3);
    await page.goto(`/item/${l.item.id}`);
    const offer = page.getByRole('button', { name: /^(forum)?Make an offer/ }).first();
    await offer.click({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Close', exact: true }).first()).toBeVisible();
    await expect(page.getByText('Cancel Offer', { exact: true })).toHaveCount(0);
  });
});
