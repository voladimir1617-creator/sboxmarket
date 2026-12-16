// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 248c: the Database search page.
//  - ?q= carried the search box's zero-width characters and doubled spaces
//    ("?q=%E2%80%8B" for an invisible-only search), and a link like that
//    seeded the box with a hidden character that hid its placeholder.
//  - On a desktop the filters stay in view beside the rows: picking a rarity
//    or a sort with the list scrolled down left the page at the foot of the
//    new list, its results line and first rows scrolled off (the rarity
//    legend in the same column already brought them into view).

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page) {
  await page.addInitScript(() => {
    try { localStorage.setItem('sb_cookie_consent', 'all'); localStorage.removeItem('sb_db_listed_only'); } catch (_) {}
  });
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    return r.fallback();
  });
}
const qParam = (page) => new URL(page.url()).searchParams.get('q');
const box = (page) => page.getByRole('searchbox', { name: 'Search items in catalogue' });
// The results line sits on screen, below the sticky site header.
const metaShown = (page) => page.locator('.db-meta').evaluate((el) => {
  const top = el.getBoundingClientRect().top;
  const nav = document.querySelector('nav.nav')?.getBoundingClientRect().bottom || 0;
  return top >= nav - 1 && top < window.innerHeight;
});

test.describe('pass248c · Database search and filters (real jar, writes stubbed)', () => {
  test('an invisible-only search leaves no ?q= in the address', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db`);
    await expect(page.locator('.db-row a.db-name').first()).toBeVisible({ timeout: 20_000 });
    await box(page).fill('hat');
    await expect.poll(() => qParam(page)).toBe('hat');
    await box(page).fill('​');
    await page.waitForTimeout(800);
    expect(qParam(page)).toBeNull();
  });

  test('a pasted name with a doubled space and a trailing zero-width character is kept in ?q= as it searched', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db`);
    await expect(page.locator('.db-row a.db-name').first()).toBeVisible({ timeout: 20_000 });
    await box(page).fill('Wizard  Hat​');
    await expect(page.locator('.db-meta')).toContainText(/^1 result/, { timeout: 8000 });
    await expect.poll(() => qParam(page)).toBe('Wizard Hat');
  });

  test('a /db?q= link holding only a zero-width character opens with an empty box and the whole catalogue', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db?q=%E2%80%8B`);
    await expect(page.locator('.db-row a.db-name').first()).toBeVisible({ timeout: 20_000 });
    // Empty, so its "Search items…" placeholder shows.
    await expect(box(page)).toHaveValue('');
    await expect.poll(() => qParam(page)).toBeNull();
  });

  for (const [label, pick] of [
    ['a rarity', (page) => page.getByLabel('Filter catalogue by rarity').selectOption('Limited')],
    ['a sort', (page) => page.getByLabel('Sort catalogue by').selectOption('most_traded')],
  ]) {
    test(`desktop: picking ${label} at the foot of the list brings the new results line into view`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await useJar(page);
      await page.goto(`${JAR}/db`);
      const rows = page.locator('.db-table tbody tr.db-row');
      await expect(rows.nth(25)).toBeVisible({ timeout: 20_000 });
      await rows.last().scrollIntoViewIfNeeded();
      expect(await metaShown(page)).toBe(false);
      const landed = page.waitForResponse((r) => r.url().includes('/api/database'));
      await pick(page);
      await landed;
      await expect(page.getByRole('status', { name: 'Loading database' })).toHaveCount(0);
      await expect.poll(() => metaShown(page)).toBe(true);
    });
  }
});
