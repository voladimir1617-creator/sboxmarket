// @ts-check
const { test, expect } = require('@playwright/test');
const { confirmAll } = require('./ask');

// Defect pass 241b: the Following and Blocked lists on Personal Info.
// - A Retry on either list's load-failure row that failed again left focus on
//   whatever followed the row (Following's went to Blocked's "Unblock all
//   users"), so Enter for another try asked to clear every block instead.
// - Back from a stall opened from either list left focus on <body>, so a
//   keyboard user started again from the top of the page.
// - Unblock all answered { removed: 0 } (already cleared elsewhere) and the
//   toast still said "Cleared N blocks" for the rows on screen.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
  await confirmAll(page);
  await page.addInitScript(() => {
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(await write(u.pathname, req));
    const body = await read(u.pathname, req, r);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
const toastText = (page) => page.locator('.sale-toast').first();
const BLOCKS = { count: 2, items: [{ blockedUserId: 2, displayName: 'AtlasTrades', createdAt: Date.now() }, { blockedUserId: 9, displayName: 'dave', createdAt: Date.now() }] };
const FOLLOWS = [{ id: 1, sellerUserId: 2, notificationsMuted: false }, { id: 2, sellerUserId: 9, notificationsMuted: false }];

test.describe('pass241b · Following and Blocked lists on Personal Info (real jar, writes stubbed)', () => {
  test('Following: a Retry that fails again keeps focus on Retry, not on "Unblock all users"', async ({ page }) => {
    let reads = 0;
    await useJar(page, {
      read: (p) => {
        if (p === '/api/follows') { reads++; return json({ error: 'down' }, 500); }
        if (p === '/api/profile/blocks') return json(BLOCKS);
        return null;
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const retry = page.getByRole('alert').filter({ hasText: 'Could not load the sellers you follow' }).getByRole('button', { name: 'Retry' });
    await expect(page.getByRole('button', { name: 'Unblock all users' })).toBeVisible({ timeout: 20_000 });
    await retry.focus();
    const before = reads;
    await page.keyboard.press('Enter');
    await expect.poll(() => reads).toBeGreaterThan(before);
    await expect(retry).toBeVisible();
    await page.waitForTimeout(300);
    await expect(retry).toBeFocused();
  });

  test('Blocked: a Retry that fails again keeps focus on Retry', async ({ page }) => {
    let reads = 0;
    await useJar(page, {
      read: (p) => {
        if (p === '/api/profile/blocks') { reads++; return json({ error: 'down' }, 500); }
        return null;
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const retry = page.getByRole('alert').filter({ hasText: 'Could not load the users you blocked' }).getByRole('button', { name: 'Retry' });
    await retry.focus({ timeout: 20_000 });
    const before = reads;
    await page.keyboard.press('Enter');
    await expect.poll(() => reads).toBeGreaterThan(before);
    await expect(retry).toBeVisible();
    await page.waitForTimeout(300);
    await expect(retry).toBeFocused();
  });

  test('Following: Back from a seller\'s stall focuses that seller\'s link', async ({ page }) => {
    await useJar(page, {
      read: (p) => {
        if (p === '/api/follows') return json(FOLLOWS);
        if (p === '/api/sellers/names') return json({ 2: 'AtlasTrades', 9: 'dave' });
        return null;
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const list = page.getByRole('list', { name: 'Sellers you follow' });
    await list.getByRole('link', { name: 'AtlasTrades' }).click({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/stall\/2$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/profile\/personal$/);
    await expect(list.getByRole('link', { name: 'AtlasTrades' })).toBeFocused({ timeout: 10_000 });
  });

  test('Blocked: Back from a user\'s stall focuses that user\'s link', async ({ page }) => {
    await useJar(page, { read: (p) => (p === '/api/profile/blocks' ? json(BLOCKS) : null) });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const list = page.getByRole('list', { name: 'Blocked users' });
    await list.getByRole('link', { name: 'AtlasTrades' }).click({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/stall\/2$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/profile\/personal$/);
    await expect(list.getByRole('link', { name: 'AtlasTrades' })).toBeFocused({ timeout: 10_000 });
  });

  test('Blocked: Unblock all that removed nothing does not claim "Cleared 2 blocks"', async ({ page }) => {
    await useJar(page, {
      read: (p) => (p === '/api/profile/blocks' ? json(BLOCKS) : null),
      write: (p, req) => (p === '/api/profile/blocks' && req.method() === 'DELETE' ? json({ removed: 0 }) : json({ ok: true })),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    await page.getByRole('button', { name: 'Unblock all users' }).click({ timeout: 20_000 });
    await expect(toastText(page)).toContainText('Nothing to unblock.');
    await expect(toastText(page)).not.toContainText('Cleared');
  });
});
