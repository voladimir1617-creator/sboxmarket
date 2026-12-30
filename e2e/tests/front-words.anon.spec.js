// What the public pages say and link to: the market's promise, the Help
// Center's page names, the home row and the demo's notice.
const { test, expect } = require('@playwright/test');

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

for (const width of [390, 1440]) {
  test(`the market says the payment is held and links to the fees, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/market');
    const line = page.locator('.results-trust');
    await expect(line).toHaveText("Payment held until it's yours · only a card fee", { timeout: 15_000 });
    await expect(line).toHaveAttribute('href', '/fees');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await line.click();
    await expect(page.getByTestId('faq-fee-tiles')).toContainText(/0%\s*Buying fee/);
  });
}

test('pages the Help Center names are links to them', async ({ page }) => {
  await page.goto('/help');
  const lead = page.locator('.info-lead');
  await expect(lead.getByRole('link', { name: 'FAQ' })).toHaveAttribute('href', '/faq', { timeout: 15_000 });
  await expect(lead.getByRole('link', { name: 'support ticket' })).toHaveAttribute('href', '/support');
  const steps = page.locator('.help-step-body');
  await expect(steps.getByRole('link', { name: 'Trades page' })).toHaveAttribute('href', '/profile/trades');
  await expect(steps.getByRole('link', { name: 'Sell Items' })).toHaveAttribute('href', '/sell');
  await page.getByRole('button', { name: 'Can I cancel a purchase or a sale?' }).click();
  const answer = page.locator('.help-faq-a');
  await expect(answer).toContainText('go to Profile → Trades, open Details and press Cancel');
  await answer.getByRole('link', { name: 'Profile → Trades' }).click();
  await expect(page).toHaveURL(/\/profile\/trades$/);
});

// [listings on the market, names in the row]
for (const [count, row] of [
  [9, ['Skin 4', 'Skin 5', 'Skin 6', 'Skin 7', 'Skin 8', 'Skin 9']],
  [7, ['Skin 2', 'Skin 3', 'Skin 4', 'Skin 5', 'Skin 6', 'Skin 7']],
  [4, ['Skin 1', 'Skin 2', 'Skin 3', 'Skin 4']]
]) {
  test(`the home row repeats the big pictures only to fill up: ${count} for sale`, async ({ page }) => {
    const rows = Array.from({ length: count }, (_, i) => ({ id: i + 1, price: 50 - i, status: 'ACTIVE', listingType: 'BUY_NOW',
      sellerUserId: 7, listedAt: Date.now(), item: { id: i + 1, name: `Skin ${i + 1}`, category: 'Hats', rarity: 'Standard' } }));
    await page.route('**/api/**', (r) => r.fulfill(json({})));
    await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ signedIn: false })));
    await page.route('**/api/listings?**', (r) => r.fulfill(json(r.request().url().includes('showcase') ? { items: rows, total: count } : rows)));
    await page.goto('/');
    await expect(page.locator('.csfloat-home-hero-feature-name')).toHaveText(['Skin 1', 'Skin 2', 'Skin 3'], { timeout: 20_000 });
    await expect(page.locator('.csfloat-home-preview .grid-card-link')).toHaveText(row);
  });
}

test("the demo's notice is there before the app and does not move the page", async ({ page }) => {
  const notice = { id: -1, severity: 'INFO', message: 'This is a demo of SkinBox. Listings and sales are samples, and no real money moves.' };
  const meta = `<meta name="demo-notice" content="${JSON.stringify(notice).replace(/"/g, '&quot;')}">`;
  // As the demo's server sends it (OpenGraphController.withDemoNotice).
  await page.route((u) => u.pathname === '/market', async (r) => {
    const got = await r.fetch();
    return r.fulfill({ response: got, body: (await got.text()).replace('</head>', meta + '</head>') });
  });
  await page.route('**/api/announcement', async (r) => {
    await new Promise((ok) => setTimeout(ok, 1500));
    return r.fulfill(json({ announcement: notice }));
  });
  let release;
  const held = new Promise((ok) => { release = ok; });
  await page.route((u) => u.pathname === '/js/app.js', async (r) => { await held; await r.continue(); });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/market', { waitUntil: 'commit' });
  const line = page.locator('.announce-banner');
  await expect(page.locator('.boot-skel .announce-banner')).toContainText(notice.message);
  const top = async () => (await page.locator('.nav').first().boundingBox()).y;
  const before = await top();
  expect(before).toBeGreaterThan(40);
  release();
  const close = page.getByRole('button', { name: 'Dismiss announcement' });
  await expect(close).toBeVisible({ timeout: 15_000 });
  expect(await top()).toBe(before);
  const answered = page.waitForResponse('**/api/announcement');
  await answered;
  await expect(line).toHaveCount(1);
  expect(await top()).toBe(before);

  // Closed once, it stays away: not drawn again before the app either.
  await close.click();
  await expect(line).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.results-trust')).toBeVisible({ timeout: 15_000 });
  await expect(line).toHaveCount(0);
});
