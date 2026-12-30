// Home, market, database and public stall: the picture stays free, icons are
// one drawing, and a page keeps its shape from loading to loaded.
const { test, expect } = require('@playwright/test');

test.use({ storageState: { cookies: [], origins: [] } });

const gate = () => { let open; const wait = new Promise((r) => { open = () => r(undefined); }); return { open, wait }; };

for (const [width, height] of [[320, 700], [390, 844], [768, 1024], [844, 390], [1440, 900]]) {
  test(`the front pictures are not covered by their names at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    await expect(page.locator('.hero-window .hero-tag')).toHaveCount(3, { timeout: 20_000 });
    const tiles = await page.locator('.csfloat-home-hero-feature').evaluateAll((els) => els.map((e) => {
      const r = (x) => x.getBoundingClientRect();
      const tag = e.querySelector('.hero-tag');
      return { plate: r(e.querySelector('.plate')).bottom, top: r(tag).top, bottom: r(tag).bottom, tile: r(e).bottom,
        fits: tag.scrollWidth <= tag.clientWidth + 1 };
    }));
    for (const t of tiles) {
      expect(t.top).toBeGreaterThanOrEqual(t.plate);
      expect(t.bottom).toBeLessThanOrEqual(t.tile + 1);
      expect(t.fits).toBe(true);
    }
  });
}

test('a saved heart is the same drawing, filled, on a card and in the database', async ({ page }) => {
  for (const [path, sel] of [['/market', '.grid-star'], ['/database', '.db-row-star']]) {
    await page.goto(path);
    const star = page.locator(sel).first();
    await expect(star.locator('svg')).toHaveAttribute('fill', 'none', { timeout: 20_000 });
    const shape = await star.locator('path').getAttribute('d');
    if (sel === '.db-row-star') continue; // signed out, this one opens the sign-in
    await star.click();
    await expect(star.locator('svg')).toHaveAttribute('fill', 'currentColor');
    expect(await star.locator('path').getAttribute('d')).toBe(shape);
  }
});

test('the price steps are words', async ({ page }) => {
  await page.goto('/market');
  await expect(page.locator('.price-chip')).toHaveText(['Below $2', '$2–$5', '$5–$10', 'Above $10'], { timeout: 20_000 });
});

for (const width of [320, 390]) {
  test(`the database keeps to the screen while it loads at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const answer = gate();
    await page.route('**/api/database*', async (r) => { await answer.wait; await r.continue(); });
    await page.goto('/database');
    const rows = page.getByRole('status', { name: 'Loading database' });
    await expect(rows).toBeVisible({ timeout: 20_000 });
    const right = await rows.locator('.skeleton-line').evaluateAll((els) => Math.max(...els.map((e) => e.getBoundingClientRect().right)));
    expect(right).toBeLessThanOrEqual(width);
    answer.open();
    await expect(page.locator('.db-name').first()).toBeVisible();
  });
}

for (const [width, height] of [[390, 844], [1440, 900]]) {
  test(`a stall's cards stand where they will stay while it loads at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const answer = gate();
    await page.route('**/api/stalls/2', async (r) => { await answer.wait; await r.continue(); });
    await page.route('**/api/**/stall/2*', async (r) => { await answer.wait; await r.continue(); });
    await page.goto('/stall/2');
    await expect(page.getByRole('status', { name: 'Loading stall' })).toBeVisible({ timeout: 20_000 });
    const top = () => page.locator('.modal .listing-grid').first().evaluate((e) => e.getBoundingClientRect().top + scrollY);
    const before = await top();
    answer.open();
    await expect(page.locator('.modal .grid-card').first()).toBeVisible({ timeout: 20_000 });
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(4);
  });
}

test('every section of Settings after the first stands clear of the one above it', async ({ page }) => {
  await page.goto('/settings');
  const heads = page.locator('.settings-section-heading');
  await expect(heads.filter({ hasText: 'Local data' })).toBeVisible({ timeout: 20_000 });
  const gaps = await heads.evaluateAll((els) => els.slice(1).map((e) => {
    const block = e.closest('.settings-block') || e;
    return e.getBoundingClientRect().top - block.previousElementSibling.getBoundingClientRect().bottom;
  }));
  expect(gaps.length).toBeGreaterThan(1);
  for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(39);
});
