// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 232c: Profile > Developers links while a new key's token is
// shown, and the loadout 404's Loadout Lab pointer.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { write = () => json({ ok: true }) } = {}) {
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
    return r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
const scrolled = (page) => page.evaluate(() => Math.max(window.scrollY, (document.querySelector('.layout') || {}).scrollTop || 0,
  ...[...document.querySelectorAll('.modal-backdrop')].map((el) => el.scrollTop)));

test.describe('pass232c · API key links and the loadout 404 (real jar, writes stubbed)', () => {
  test('Developers: API reference opens in a new tab while a new key is shown', async ({ page }) => {
    await useJar(page, {
      write: (p) => (p === '/api/api-keys'
        ? json({ id: 9232, label: 'my-bot', scope: 'RW', publicPrefix: 'sbx_live_ab', token: 'sbx_live_abc232token', createdAt: Date.now() })
        : json({ ok: true })),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/developers`);
    await page.getByRole('textbox', { name: 'API key label' }).fill('my-bot', { timeout: 20_000 });
    await page.getByRole('button', { name: '+ New Key' }).click();
    await expect(page.getByText('sbx_live_abc232token')).toBeVisible();
    await expect(page.getByRole('link', { name: 'How to use the API', exact: true })).toHaveAttribute('target', '_blank');
    const popup = page.context().waitForEvent('page', { timeout: 8000 }).catch(() => null);
    await page.getByTestId('api-reference-link').click();
    expect(await popup).not.toBeNull();
    // The one-time token is still on screen to copy.
    await expect(page).toHaveURL(/\/profile\/developers$/);
    await expect(page.getByText('sbx_live_abc232token')).toBeVisible();
  });

  test('loadout 404: the Loadout Lab it suggests is a link, on a phone too', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await useJar(page);
    await page.goto(`${JAR}/loadout/not-a-number`);
    await expect(page.getByRole('heading', { level: 1, name: 'Loadout not found' })).toBeVisible({ timeout: 20_000 });
    const lab = page.locator('#main').getByRole('link', { name: 'Loadout Lab', exact: true });
    await lab.click({ timeout: 5000 });
    await expect(page).toHaveURL(`${JAR}/loadout`);
    await expect(page.getByRole('heading', { level: 1, name: 'Loadout Lab' })).toBeVisible();
  });
});
