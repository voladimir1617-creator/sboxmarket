// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 247: the stall bio editor. Edit put the caret before the bio,
// text typed while a save was out vanished with the closing editor, and a
// failed save showed the bare server message without saying what failed.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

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
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
// AtlasTrades (user 2) with a bio already on the stall.
const withBio = (bio) => async (p, req, r) => {
  if (p !== '/api/listings/stall/2') return null;
  const stall = await (await r.fetch()).json();
  return json({ ...stall, seller: { ...stall.seller, stallBio: bio } });
};

test.describe('pass247 · stall bio editor (real jar, writes stubbed)', () => {
  test('Edit opens the bio with the caret at its end, so typing adds to it', async ({ page }) => {
    await useJar(page, { read: withBio('Fast trades') });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    await page.getByTitle('Edit your stall bio').click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Stall bio' });
    await expect(box).toBeFocused();
    await page.keyboard.type(', DMs open');
    await expect(box).toHaveValue('Fast trades, DMs open');
  });

  test('text typed while the bio saves stays in the box', async ({ page }) => {
    await useJar(page, {
      write: async (p) => {
        if (p === '/api/profile/stall-bio') { await later(2000); return json({ stallBio: 'Fast trades' }); }
        return json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    await page.getByTitle(/Edit your stall bio|Add a short bio/).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Stall bio' });
    await box.fill('Fast trades');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Saving…' })).toBeVisible();
    await box.focus();
    await page.keyboard.press('End');
    await page.keyboard.type(', DMs open');
    await expect(page.locator('.sale-toast').first()).toContainText(/Bio added/, { timeout: 8000 });
    // The save landed, and the newer text is still there to save next.
    await expect(box).toHaveValue('Fast trades, DMs open');
  });

  test('a failed bio save says what failed and keeps the error ref', async ({ page }) => {
    await useJar(page, {
      write: (p) => (p === '/api/profile/stall-bio'
        ? { status: 500, contentType: 'application/json', headers: { 'X-Correlation-Id': 'abcd1234ef' },
            body: JSON.stringify({ code: 'INTERNAL_ERROR', message: 'Something went wrong', correlationId: 'abcd1234ef' }) }
        : json({ ok: true })),
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    await page.getByTitle(/Edit your stall bio|Add a short bio/).click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'Stall bio' }).fill('Fast trades');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const err = page.locator('#stall-bio-err');
    await expect(err).toContainText('Could not save your bio.');
    await expect(err).toContainText('Something went wrong · ref abcd1234');
    await expect(page.getByRole('textbox', { name: 'Stall bio' })).toHaveValue('Fast trades');
  });
});
