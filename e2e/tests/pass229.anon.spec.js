// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 229: Profile Personal Info dropped keyboard focus to <body>
// after Verify (email) and after Delete account / Cancel deletion request,
// and a loadout's Delete confirm promised to remove a share link and
// favorites the loadout did not have.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
  await page.addInitScript(() => {
    // Record every confirm and answer Cancel, so nothing is acted on twice.
    window.__confirms = [];
    window.confirm = (m) => { window.__confirms.push(String(m)); return window.__confirmYes === true; };
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    // A request still out when the test ends is dropped, not failed.
    try {
      if (req.method() !== 'GET') return await r.fulfill(await write(u.pathname, req));
      const body = await read(u.pathname, req, r);
      return await (body ? r.fulfill(body) : r.fallback());
    } catch (_) { return; }
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
// The jar's own /profile/me with the user fields the test controls.
const profileWith = (patch) => async (p, req, r) => {
  if (p !== '/api/profile/me') return null;
  const res = await r.fetch();
  const body = await res.json();
  Object.assign(body.user, patch());
  return json(body);
};
const focusIsOnBody = (page) => page.evaluate(() => document.activeElement === document.body || !document.activeElement);

test.describe('pass229 · Profile focus after edits, loadout delete wording (real jar, writes stubbed)', () => {
  test('Profile email Verify: focus lands on the email row, not the page', async ({ page }) => {
    let verified = false;
    await useJar(page, {
      read: profileWith(() => ({ email: 'atlas@example.com', emailVerified: verified })),
      write: (p) => { if (p === '/api/profile/email/verify') verified = true; return json({ ok: true }); },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/personal`);
    await page.getByRole('textbox', { name: 'Email verification code' }).fill('abc123', { timeout: 20_000 });
    await page.getByRole('button', { name: 'Verify', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: 'Email verified' })).toBeVisible();
    // The code box and its Verify button are gone with the unverified state.
    await expect(page.getByRole('button', { name: 'Verify', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Edit email address' })).toBeFocused();
  });

  test('Profile Delete account and Cancel deletion request keep focus on the button that replaces them', async ({ page }) => {
    let requestedAt = null;
    await useJar(page, {
      read: profileWith(() => ({ deletionRequestedAt: requestedAt })),
      write: (p) => {
        if (p === '/api/profile/delete-account') requestedAt = Date.now() - 1000;
        if (p === '/api/profile/delete-account/cancel') requestedAt = null;
        return json({ ok: true });
      },
    });
    await page.addInitScript(() => { window.__confirmYes = true; });
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/personal`);
    await page.getByRole('button', { name: 'Delete account' }).focus({ timeout: 20_000 });
    await page.keyboard.press('Enter');
    const cancel = page.getByRole('button', { name: 'Cancel deletion request' });
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Delete account' })).toBeFocused();
    expect(await focusIsOnBody(page)).toBe(false);
  });

  test('Loadout Delete confirm names the filled slots, favorites and share link it removes', async ({ page }) => {
    const base = { ownerUserId: 2, ownerName: 'AtlasTrades', totalValue: 0, createdAt: 1, updatedAt: 1 };
    const slots = (n) => ['Hats', 'Jackets', 'Shirts', 'Pants', 'Gloves', 'Boots', 'Accessories', 'Wild']
      .map((slot, i) => ({ id: 9000 + i, loadoutId: 0, slot, itemId: i < n ? i + 1 : null, itemName: i < n ? 'Item ' + i : null, locked: false }));
    const loadouts = {
      9902: { loadout: { ...base, id: 9902, name: 'Shown set', visibility: 'PUBLIC', favorites: 3 }, slots: slots(2), favorited: false },
    };
    await useJar(page, {
      read: (p) => { const m = p.match(/^\/api\/loadouts\/(\d+)$/); return m && loadouts[m[1]] ? json(loadouts[m[1]]) : null; },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/loadout/9902`);
    await page.getByRole('button', { name: 'Delete', exact: true }).click({ timeout: 20_000 });
    const shown = await page.evaluate(() => window.__confirms);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatch(/2 filled slots/);
    expect(shown[0]).toMatch(/3 favorites/);
    expect(shown[0]).toMatch(/share link/);
  });

  test('Loadout Delete confirm on a private empty loadout promises no share link or favorites', async ({ page }) => {
    const loadout = {
      loadout: { id: 9903, ownerUserId: 2, ownerName: 'AtlasTrades', name: 'Draft set', visibility: 'PRIVATE', favorites: 0, totalValue: 0, createdAt: 1, updatedAt: 1 },
      slots: [], favorited: false,
    };
    await useJar(page, { read: (p) => (p === '/api/loadouts/9903' ? json(loadout) : null) });
    await signIn(page, 2);
    await page.goto(`${JAR}/loadout/9903`);
    await page.getByRole('button', { name: 'Delete', exact: true }).click({ timeout: 20_000 });
    const shown = await page.evaluate(() => window.__confirms);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain('Delete "Draft set"?');
    expect(shown[0]).not.toMatch(/share link|favorites|slots/);
  });
});
