// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 216: the market count after a failed filter change, invisible-only
// support tickets, and the Loadout Lab slot filter after Cancel / Escape.

const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0 };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const boom = () => json({ code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' }, 500);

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
    const body = await read(u.pathname, req, u);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);

test.describe('pass216 · market count after a failed filter change (real jar)', () => {
  test('a category whose listings fail to load does not count the old rows as that category\'s', async ({ page }) => {
    await useJar(page, {
      read: (p, _req, u) => (p === '/api/listings' && u.searchParams.get('category') === 'Hats' ? boom() : null),
    });
    await page.goto(`${JAR}/market`);
    await expect(page.locator('.grid-card').first()).toBeVisible({ timeout: 20_000 });
    await page.locator('.csfloat-subnav-tab', { hasText: 'Hats' }).click();
    await expect(page.getByTestId('market-stale-warning')).toBeVisible({ timeout: 8000 });
    // The rows on screen are every category's, not Hats'.
    const count = page.locator('.results-meta');
    await expect(count).toContainText(/items? found/);
    await expect(count).not.toContainText(/in Hats/);
  });
});

test.describe('pass216 · support ticket with an invisible-only subject (real jar, writes stubbed)', () => {
  test('a subject of zero-width spaces is marked blank and never sent', async ({ page }) => {
    const sent = [];
    await useJar(page, {
      read: (p) => (p === '/api/support/tickets' ? json([]) : null),
      write: (p) => {
        if (p === '/api/support/tickets') { sent.push(p); return json({ code: 'INVALID_SUBJECT', message: 'Subject is required' }, 400); }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/support`);
    await page.getByRole('button', { name: '+ New Ticket' }).first().click({ timeout: 20_000 });
    const subject = page.getByRole('textbox', { name: 'Ticket subject' });
    await subject.fill('​​');
    await page.getByRole('textbox', { name: 'Ticket message body' }).fill('My trade is stuck');
    await page.getByRole('button', { name: 'Submit Ticket' }).click();
    await expect(subject).toHaveAttribute('aria-invalid', 'true', { timeout: 3000 });
    await expect(subject).toBeFocused();
    await expect(page.locator('.sale-toast').first()).toContainText(/Add a subject and a message first/);
    expect(sent).toEqual([]);
  });
});

test.describe('pass216 · Loadout Lab slot filter after Cancel and Escape (stubbed)', () => {
  test('+ Add reopens the slot list unfiltered after the last search was abandoned', async ({ page }) => {
    const loadout = { id: 77, name: 'Night set', ownerUserId: ME.id, ownerName: ME.displayName, visibility: 'PRIVATE', favorites: 0, totalValue: 0, filledSlots: 0 };
    await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
    await page.route('**/api/**', (r) => r.fulfill(json({})));
    await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
    await page.route('**/api/loadouts/mine', (r) => r.fulfill(json([loadout])));
    await page.route('**/api/loadouts/77', (r) => r.fulfill(json({ loadout, slots: [], favorited: false })));
    await page.route('**/api/database?**', (r) => r.fulfill(json({ items: [
      { id: 11, name: 'Wizard Hat', category: 'Hats', lowestPrice: 2 },
      { id: 15, name: 'Fisherman Cap', category: 'Hats', lowestPrice: 3 },
    ], total: 2, indexed: 2 })));
    await page.goto('/loadout/77');
    const add = page.getByRole('button', { name: 'Add an item to the Hats slot' });
    const filter = page.getByRole('textbox', { name: 'Filter Hats items' });
    const wizard = page.getByRole('button', { name: /^Add Wizard Hat to the Hats slot/ });

    // Escape out of a search that matched nothing.
    await add.click();
    await filter.fill('zz');
    await expect(page.locator('.loadout-picker')).toContainText('No items match.');
    await filter.press('Escape');
    await expect(add).toBeFocused();
    await add.click();
    await expect(filter).toHaveValue('');
    await expect(wizard).toBeVisible();

    // And Cancel after narrowing to one item.
    await filter.fill('fisher');
    await expect(wizard).toHaveCount(0);
    await page.getByRole('button', { name: 'Cancel adding to the Hats slot' }).click();
    await add.click();
    await expect(filter).toHaveValue('');
    await expect(wizard).toBeVisible();
  });
});
