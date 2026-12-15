// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 223c: the Notifications page with its picked type muted, the
// Following list's "+ N more" across Back, and the market
// tab title on a category landing.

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
    const body = await read(u.pathname, req);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);

// Follows for the signed-in user: seller 2 (AtlasTrades, a real stall) plus
// made-up sellers whose names come from the stubbed names read.
function follows(ids, names) {
  return (p) => {
    if (p === '/api/follows') return json(ids.map((id, i) => ({ id: i + 1, sellerUserId: id, notificationsMuted: false })));
    if (p === '/api/sellers/names') return json(names);
    return null;
  };
}

test.describe('pass223c · Notifications page with its picked type muted (real jar, reads stubbed)', () => {
  test('the Matches filter with Matches muted says they are muted, not that there are none', async ({ page }) => {
    const now = Date.now();
    const items = [
      { id: 1, kind: 'LISTING_MATCH', title: 'Saved search match', body: 'Wizard Hat', read: false, createdAt: now - 60e3 },
      { id: 2, kind: 'LISTING_MATCH', title: 'Saved search match', body: 'Red Beanie', read: false, createdAt: now - 90e3 },
      { id: 3, kind: 'TRADE_COMPLETED', title: 'Trade complete', body: 'Blue Cap', read: true, createdAt: now - 120e3 },
      { id: 4, kind: 'OFFER_RECEIVED', title: 'New offer', body: 'Grey Hoodie', read: false, createdAt: now - 150e3 },
    ];
    await page.addInitScript(() => { try { localStorage.setItem('sb_mute_kinds', '["MATCHES"]'); } catch (_) {} });
    await useJar(page, { read: (p) => (p === '/api/notifications' ? json({ items, unread: 3 }) : null) });
    await signIn(page, 2);
    await page.goto(`${JAR}/notifications?kind=matches`);
    await expect(page.getByRole('heading', { level: 2, name: /Matches notifications are muted/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('heading', { level: 2, name: /No matches notifications/ })).toHaveCount(0);
  });
});

test.describe('pass223c · Following list on Personal Info (real jar, reads stubbed)', () => {
  test('Back from a seller opened past "+ N more" keeps the list open on that seller', async ({ page }) => {
    const ids = [101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 2];
    const names = Object.fromEntries(ids.map((id) => [id, id === 2 ? 'AtlasTrades' : `Seller${id}`]));
    await useJar(page, { read: follows(ids, names) });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const list = page.getByRole('list', { name: 'Sellers you follow' });
    await list.getByRole('button', { name: '+ 1 more' }).click({ timeout: 20_000 });
    await list.getByRole('link', { name: 'AtlasTrades' }).click();
    await expect(page).toHaveURL(/\/stall\/2$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/profile\/personal$/);
    await expect(list.getByRole('link', { name: 'AtlasTrades' })).toBeVisible({ timeout: 20_000 });
    await expect(list.getByRole('button', { name: 'Show fewer' })).toHaveAttribute('aria-expanded', 'true');
  });
});

test.describe('pass223c · market category landing title (real jar)', () => {
  test('the tab names the category, as the heading does, and follows a category change', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/market?category=Hats`);
    await expect(page.locator('h1#market-heading')).toHaveText('Marketplace: Hats', { timeout: 20_000 });
    await expect(page).toHaveTitle(/^(\(\S+\) )?Marketplace: Hats · /);
    await page.getByRole('navigation', { name: 'Category filter' }).getByRole('button', { name: 'Jackets', exact: true }).click();
    await expect(page).toHaveTitle(/^(\(\S+\) )?Marketplace: Jackets · /);
    await page.getByRole('navigation', { name: 'Category filter' }).getByRole('button', { name: 'All', exact: true }).click();
    await expect(page).toHaveTitle(/^(\(\S+\) )?Marketplace · /);
  });
});
