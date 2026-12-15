// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 228c: the stall's search box after a link to the same stall
// and after Back/Forward between two of its entries. The stall id did not
// change, so the stall never re-read its URL: the box kept the old text and
// kept filtering the listings by it under a URL that names another search.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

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

// Seller 2 (AtlasTrades) gets a "New follower" ping, which the server links to /stall/2.
const FOLLOW_PING = {
  id: 9228, kind: 'SELLER_FOLLOWED', title: 'New follower · carol', body: 'carol is now following your stall.',
  read: false, createdAt: Date.now() - 60_000, refId: 3, path: '/stall/2',
};
const readNotifications = (p) => (p === '/api/notifications' ? json({ items: [FOLLOW_PING], unread: 1 }) : null);

const stallBox = (page) => page.getByLabel('Filter stall by item name or category');
const stallListings = (page) => page.locator('.modal-backdrop a[href^="/item/"]');

async function ownStallSearchedFor(page, text) {
  await useJar(page, { read: readNotifications });
  await signIn(page, 2);
  await page.goto(`${JAR}/stall/2`);
  await expect(stallBox(page)).toBeVisible({ timeout: 20_000 });
  const all = await stallListings(page).count();
  await stallBox(page).fill(text);
  await expect(page).toHaveURL(new RegExp(`/stall/2\\?name=${text}$`));
  await expect.poll(() => stallListings(page).count()).toBeLessThan(all);
  return all;
}
async function openPingFromBell(page) {
  await page.getByRole('button', { name: /^Notifications/ }).first().click();
  await page.getByRole('menuitem', { name: /New follower/ }).click();
  await expect(page).toHaveURL(/\/stall\/2$/);
}

test.describe('pass228c · stall search box vs the URL on the same stall (real jar, writes stubbed)', () => {
  test('bell ping to the same stall: the box and listings follow the bare URL', async ({ page }) => {
    const all = await ownStallSearchedFor(page, 'hat');
    await openPingFromBell(page);
    // The new entry names no search: the box is empty and every listing is back.
    await expect(stallBox(page)).toHaveValue('');
    await expect(stallListings(page)).toHaveCount(all);
    await expect(page).toHaveURL(/\/stall\/2$/);
  });

  test('Back and Forward between two entries of the same stall: the box shows what each URL names', async ({ page }) => {
    await ownStallSearchedFor(page, 'hat');
    await openPingFromBell(page);
    await stallBox(page).fill('boots');
    await expect(page).toHaveURL(/\/stall\/2\?name=boots$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/stall\/2\?name=hat$/);
    await expect(stallBox(page)).toHaveValue('hat');
    await page.goForward();
    await expect(page).toHaveURL(/\/stall\/2\?name=boots$/);
    await expect(stallBox(page)).toHaveValue('boots');
  });
});
