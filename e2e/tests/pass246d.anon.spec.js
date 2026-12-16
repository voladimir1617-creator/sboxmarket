// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 246 (D): the Loadout Lab's public loadouts gallery.
// - A card whose owner has a blank (U+3164-only) Steam name read "by ㅤ",
//   and its link was named "… by ㅤ"; the loadout page itself says "By anon".
// - Dragging across a card's text to copy it ended in a click that opened
//   the loadout and threw the selection away.
// - A middle-click on a card (outside its name link) did nothing, though a
//   Ctrl-click on it opens the loadout in a new tab.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

const card = (id, name, ownerName) => ({
  id, name, ownerName, ownerUserId: 2, favorites: 3, totalValue: '0', filledSlots: 0, visibility: 'PUBLIC', previewItems: [],
});
const LOADOUTS = [card(24601, 'Pass246 Night set', 'ㅤ'), card(24602, 'Pass246 Day set', 'AtlasTrades')];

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
    if (u.pathname === '/api/loadouts/discover') return r.fulfill(json(LOADOUTS));
    const m = u.pathname.match(/^\/api\/loadouts\/(\d+)$/);
    if (m) {
      const l = LOADOUTS.find((x) => String(x.id) === m[1]);
      return r.fulfill(l ? json({ loadout: l, slots: [], favorited: false }) : json({ message: 'Not found' }, 404));
    }
    return r.fallback();
  });
}

async function openDiscover(page) {
  await useJar(page);
  await page.goto(`${JAR}/loadout`);
  await expect(page.locator('.loadout-card')).toHaveCount(2, { timeout: 20_000 });
}

test.describe('pass246d · Loadout Lab Discover cards (real jar, loadouts stubbed)', () => {
  test('a card whose owner has a blank Steam name says "by anon", in its text and its link name', async ({ page }) => {
    await openDiscover(page);
    const blank = page.locator('.loadout-card').filter({ hasText: 'Pass246 Night set' });
    await expect(blank.locator('.loadout-card-owner')).toHaveText('by anon');
    await expect(page.getByRole('link', { name: /^Open loadout Pass246 Night set by anon \(/ })).toBeVisible();
    // A named owner is still named.
    await expect(page.locator('.loadout-card').filter({ hasText: 'Pass246 Day set' }).locator('.loadout-card-owner')).toHaveText('by AtlasTrades');
  });

  test('dragging across a card to select its text keeps the selection instead of opening the loadout', async ({ page }) => {
    await openDiscover(page);
    const owner = page.locator('.loadout-card').filter({ hasText: 'Pass246 Day set' }).locator('.loadout-card-owner');
    const box = await owner.boundingBox();
    if (!box) throw new Error('no owner line');
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    await expect(page).toHaveURL(/\/loadout$/);
    expect(await page.evaluate(() => String(getSelection()))).toContain('Atlas');
    // A plain click on the card still opens it.
    await owner.click();
    await expect(page).toHaveURL(/\/loadout\/24602$/);
  });

  test('a middle-click on a card opens its loadout in a new tab, as a Ctrl-click does', async ({ page, context }) => {
    await openDiscover(page);
    const popup = context.waitForEvent('page', { timeout: 5000 });
    await page.locator('.loadout-card').filter({ hasText: 'Pass246 Day set' }).locator('.loadout-card-meta').click({ button: 'middle' });
    const tab = await popup;
    await tab.waitForURL(/\/loadout\/24602$/, { waitUntil: 'commit' });
    // This tab stays on the list.
    await expect(page).toHaveURL(/\/loadout$/);
  });
});
