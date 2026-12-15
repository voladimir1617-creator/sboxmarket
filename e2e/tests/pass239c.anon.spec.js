// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 239c: the Loadout Lab list page. On a phone the new-loadout
// name box was squeezed to a sliver beside the full-width Create button;
// browser Back from a loadout just made left focus on <body> instead of its
// card; the empty state's "Create my first loadout" did nothing with the box
// already open, and closing the box sent focus up to the toolbar's + Create;
// and a Retry that failed again left focus on the tab bar.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const boom = () => json({ code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' }, 500);

// Real jar for every other read; every write is stubbed, so no server data changes.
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

// User 3's own loadouts, stubbed so the run does not depend on server data.
const mine = (id, name) => ({ id, ownerUserId: 3, ownerName: 'carol', name, visibility: 'PUBLIC', favorites: 0, totalValue: 0, filledSlots: 0 });

test.describe('pass239c · Loadout Lab list page (real jar, writes stubbed)', () => {
  test('on a phone the new-loadout name box keeps a usable width', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await useJar(page);
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout`);
    await page.getByRole('button', { name: '+ Create', exact: true }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await expect(box).toBeFocused();
    const w = await box.evaluate((el) => el.getBoundingClientRect().width);
    expect(w).toBeGreaterThanOrEqual(200);
  });

  test('browser Back from a loadout just made focuses its card', async ({ page }) => {
    let made = false;
    await useJar(page, {
      read: (p) => (p === '/api/loadouts/mine' ? json(made ? [mine(90210, 'Night kit'), mine(90211, 'Old kit')] : [mine(90211, 'Old kit')])
        : p === '/api/loadouts/90210' ? json({ loadout: mine(90210, 'Night kit'), slots: [], favorited: false })
        : null),
      write: (p) => {
        if (p === '/api/loadouts') { made = true; return json(mine(90210, 'Night kit')); }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout?view=mine`);
    await page.getByRole('button', { name: '+ Create', exact: true }).click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'New loadout name' }).fill('Night kit');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/loadout\/90210$/);
    await expect(page.getByRole('button', { name: 'Add an item to the Hats slot' })).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL(/\/loadout\?view=mine$/);
    await expect(page.getByRole('link', { name: /^Open loadout Night kit/ })).toBeFocused();
  });

  test('the empty state Create button goes to the open name box, and closing it comes back', async ({ page }) => {
    await useJar(page, { read: (p) => (p === '/api/loadouts/mine' ? json([]) : null) });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout?view=mine`);
    const first = page.getByRole('button', { name: /Create my first loadout/ });
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await first.click({ timeout: 20_000 });
    await expect(box).toBeFocused();
    // Escape leaves focus on the button that opened the box, not the toolbar.
    await page.keyboard.press('Escape');
    await expect(box).toHaveCount(0);
    await expect(first).toBeFocused();
    // Opened from the toolbar, the same button takes the user to the box.
    await page.getByRole('button', { name: '+ Create', exact: true }).click();
    await box.fill('Spring');
    await first.focus();
    await page.keyboard.press('Enter');
    await expect(box).toBeFocused();
    await expect(box).toHaveValue('Spring');
  });

  test('a Retry that fails again keeps focus on Retry', async ({ page }) => {
    await useJar(page, { read: (p) => (p === '/api/loadouts/mine' ? boom() : null) });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout?view=mine`);
    const retry = page.getByRole('button', { name: 'Retry' });
    await retry.focus({ timeout: 20_000 });
    await page.keyboard.press('Enter');
    await expect(page.getByText("Couldn't load loadouts")).toBeVisible();
    await expect(retry).toBeFocused();
    // And once more: Enter tries again instead of landing on the My Loadouts tab.
    await page.keyboard.press('Enter');
    await expect(page.getByText("Couldn't load loadouts")).toBeVisible();
    await expect(retry).toBeFocused();
  });
});
