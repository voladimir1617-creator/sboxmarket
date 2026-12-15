// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 230: the Following and Blocked lists on Personal Info. A seller
// or user whose Steam name is only blank characters (U+3164) showed an empty
// link, a button named "Unfollow ㅤ" / "Unblock ㅤ" and a toast "@ㅤ ...";
// the stall's "You've blocked this seller" Unblock toast too. The Blocked
// list's "+ N more" closed again on Back from a user opened past #10.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const BLANK = 'ㅤ';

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
const toastText = (page) => page.locator('.sale-toast').first();

test.describe('pass230 · Following and Blocked lists on Personal Info (real jar, reads and writes stubbed)', () => {
  test('Following: a seller with a blank name is listed by id and the unfollow toast names no "@"', async ({ page }) => {
    await useJar(page, {
      read: (p) => {
        if (p === '/api/follows') return json([{ id: 1, sellerUserId: 2, notificationsMuted: false }]);
        if (p === '/api/sellers/names') return json({ 2: BLANK });
        return null;
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const list = page.getByRole('list', { name: 'Sellers you follow' });
    await expect(list.getByRole('link', { name: 'Seller #2', exact: true })).toBeVisible({ timeout: 20_000 });
    await list.getByRole('button', { name: 'Unfollow Seller #2', exact: true }).click();
    await expect(page.locator('.sale-toast-line2').first()).toHaveText('Unfollowed.');
  });

  test('Blocked: a user with a blank name is listed by id and the unblock toast names no "@"', async ({ page }) => {
    await useJar(page, {
      read: (p) => (p === '/api/profile/blocks'
        ? json({ count: 1, items: [{ blockedUserId: 2, displayName: BLANK, createdAt: Date.now() }] })
        : null),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const list = page.getByRole('list', { name: 'Blocked users' });
    await expect(list.getByRole('link', { name: 'User #2', exact: true })).toBeVisible({ timeout: 20_000 });
    await list.getByRole('button', { name: 'Unblock User #2', exact: true }).click();
    await expect(toastText(page)).toContainText('unblocked');
    await expect(toastText(page)).not.toContainText('@');
  });

  test('Blocked: Back from a user opened past "+ N more" keeps the list open on that user', async ({ page }) => {
    const ids = [101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 2];
    const items = ids.map((id) => ({ blockedUserId: id, displayName: id === 2 ? 'AtlasTrades' : `User${id}`, createdAt: Date.now() }));
    await useJar(page, { read: (p) => (p === '/api/profile/blocks' ? json({ count: items.length, items }) : null) });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const list = page.getByRole('list', { name: 'Blocked users' });
    await list.getByRole('button', { name: '+ 1 more' }).click({ timeout: 20_000 });
    await list.getByRole('link', { name: 'AtlasTrades' }).click();
    await expect(page).toHaveURL(/\/stall\/2$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/profile\/personal$/);
    await expect(list.getByRole('link', { name: 'AtlasTrades' })).toBeVisible({ timeout: 20_000 });
    await expect(list.getByRole('button', { name: 'Show fewer' })).toHaveAttribute('aria-expanded', 'true');
  });

  test('stall: Unblock in the "You\'ve blocked this seller" banner names no "@" for a blank name', async ({ page }) => {
    let blocked = true;
    await useJar(page, {
      read: async (p, req, r) => {
        if (p !== '/api/listings/stall/2') return null;
        const body = await (await r.fetch()).json();
        body.seller = { ...body.seller, displayName: BLANK, name: BLANK };
        body.blockedByViewer = blocked;
        return json(body);
      },
      write: (p) => { if (p === '/api/profile/blocks/2') blocked = false; return json({ removed: 1 }); },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: 'Unblock', exact: true }).click({ timeout: 20_000 });
    await expect(toastText(page)).toContainText('unblocked');
    await expect(toastText(page)).not.toContainText('@');
  });
});
