// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 222 (c): names on the avatar stand-in, the account chip and
// Profile > Personal; the account menu's item for the page already open.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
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
    if (req.method() !== 'GET') return r.fulfill(await write(u.pathname, req));
    const body = await read(u.pathname, req, r);
    try { return body ? await r.fulfill(body) : await r.fallback(); } catch (_) { return; }
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
// The signed-in user as the jar reads it, with this Steam name and no photo.
async function withSteamName(page, name) {
  await useJar(page, {
    read: async (p, req, r) => {
      if (p !== '/api/auth/steam/me' && p !== '/api/profile/me') return null;
      // A read still in flight when the page moves on is dropped, not failed.
      let res, body;
      try { res = await r.fetch(); body = await res.json(); } catch (_) { return null; }
      const u = p === '/api/profile/me' ? body && body.user : body;
      if (u) { u.displayName = name; u.avatarUrl = null; }
      return json(body, res.status());
    },
  });
  await signIn(page, 2);
}

test.describe('pass222c · names and the account menu (real jar, writes stubbed)', () => {
  test('avatar stand-in: two whole characters, no zero-width ones', async ({ page }) => {
    await withSteamName(page, 'B\u{1F480}b');
    await page.goto(`${JAR}/profile`);
    // Half an emoji was drawn as a replacement mark: "B\uD83D".
    await expect(page.locator('.user-chip-avatar [role=img]')).toHaveText('B\u{1F480}', { timeout: 20_000 });
    await expect(page.locator('.profile-avatar [role=img]')).toHaveText('B\u{1F480}');

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await withSteamName(page, '​zed');
    await page.goto(`${JAR}/profile`);
    // A leading zero-width space left a single visible letter.
    await expect(page.locator('.profile-avatar [role=img]')).toHaveText('ZE', { timeout: 20_000 });
  });

  test('a blank-looking Steam name reads as no name on the chip and Profile', async ({ page }) => {
    // U+3164 is the usual "blank" Steam name: it draws as nothing.
    await withSteamName(page, 'ㅤ');
    await page.goto(`${JAR}/profile`);
    await expect(page.locator('.user-chip-name')).toHaveText('Player', { timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'User menu · @Player' })).toBeVisible();
    await expect(page.locator('.profile-name')).toContainText('Player');
    await page.goto(`${JAR}/profile/personal`);
    const row = page.locator('.profile-row').filter({ has: page.locator('.profile-row-label', { hasText: 'Display Name' }) });
    await expect(row.locator('.profile-row-value')).toHaveText('—');
  });

  test('account menu: the item for the open page hands focus back to the chip', async ({ page }) => {
    await useJar(page);
    await signIn(page, 3);
    await page.goto(`${JAR}/notifications`);
    const chip = page.locator('.user-chip');
    await chip.focus({ timeout: 20_000 });
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: /Notifications$/ }).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#user-menu-panel')).toHaveCount(0);
    // Focus fell to <body> with the menu; the next Tab started from the top.
    await expect(chip).toBeFocused();
  });
});
