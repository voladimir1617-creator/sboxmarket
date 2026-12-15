// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 232: browser Back from a loadout opened off the Discover list
// landed at the top of the list (or at the wrong spot on a phone) with focus
// on <body>: the list is a spinner while it re-reads, so the router's scroll
// restore fell short.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

const LOADOUTS = Array.from({ length: 30 }, (_, i) => ({
  id: 9100 + i, name: 'Pass232 Kit ' + (i + 1), ownerName: 'AtlasTrades', ownerUserId: 2,
  favorites: 30 - i, totalValue: '1.00', filledSlots: 2, visibility: 'PUBLIC', previewItems: [],
}));

// Real jar for the page; the loadout reads are stubbed and every write too.
async function useJar(page) {
  await page.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    if (u.pathname === '/api/loadouts/discover') {
      const q = (u.searchParams.get('search') || '').toLowerCase();
      return r.fulfill(json(LOADOUTS.filter((l) => l.name.toLowerCase().includes(q))));
    }
    const m = u.pathname.match(/^\/api\/loadouts\/(\d+)$/);
    if (m) {
      const l = LOADOUTS.find((x) => String(x.id) === m[1]);
      return r.fulfill(l ? json({ loadout: l, slots: [], favorited: false }) : json({ message: 'Not found' }, 404));
    }
    return r.fallback();
  });
}

// How far the list is scrolled, whichever of the panel or the window moves.
const scrolled = (page) => page.evaluate(() => {
  const panel = document.getElementById('loadout-results')?.closest('.modal-backdrop');
  return Math.max(panel ? panel.scrollTop : 0, window.scrollY || 0);
});

async function openAndComeBack(page, id) {
  await page.goto(`${JAR}/loadout`);
  const link = page.locator(`.loadout-card-name a[href="/loadout/${id}"]`);
  await link.scrollIntoViewIfNeeded({ timeout: 20_000 });
  const before = await scrolled(page);
  expect(before).toBeGreaterThan(1000);
  await link.click();
  await expect(page.getByRole('button', { name: '← Back' })).toBeVisible({ timeout: 10_000 });
  await page.goBack();
  await expect(page.locator('.loadout-card').first()).toBeVisible({ timeout: 10_000 });
  return before;
}

test.describe('pass232 · Discover loadouts Back keeps the list place (real jar, loadouts stubbed)', () => {
  test('desktop: Back from a loadout card returns to that card, focused, not the top of the list', async ({ page }) => {
    await useJar(page);
    const before = await openAndComeBack(page, 9125);
    const card = page.locator('.loadout-card-name a[href="/loadout/9125"]');
    await expect(card).toBeFocused();
    await expect(card).toBeInViewport();
    await expect.poll(() => scrolled(page)).toBeGreaterThan(before - 200);
  });

  test('phone: Back from a loadout card puts the list back where it was, focused on the card', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await useJar(page);
    const before = await openAndComeBack(page, 9124);
    const card = page.locator('.loadout-card-name a[href="/loadout/9124"]');
    await expect(card).toBeFocused();
    await expect(card).toBeInViewport();
    await expect.poll(async () => Math.abs((await scrolled(page)) - before)).toBeLessThan(200);
  });

  test('a searched Discover list: Back keeps the search and returns to the opened card', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/loadout?q=${encodeURIComponent('Pass232 Kit 2')}`);
    const link = page.locator('.loadout-card-name a[href="/loadout/9128"]');
    await link.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await link.click();
    await expect(page.getByRole('button', { name: '← Back' })).toBeVisible({ timeout: 10_000 });
    await page.goBack();
    await expect(page.getByLabel('Search public loadouts')).toHaveValue('Pass232 Kit 2');
    await expect(page.locator('.loadout-card-name a[href="/loadout/9128"]')).toBeFocused();
  });
});
