// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 232b: a seller looking at their own away stall read the buyers'
// notice ("Seller is away … You can still view their stall", "check back once
// they return"); the stall's Contact drawer for a seller with a blank Steam
// name (U+3164) was headed "Contact @ㅤ" and toasted "Message to @ㅤ sent".

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const BLANK = 'ㅤ';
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
      // App routes (no file extension) are the SPA shell.
      const file = /\.[a-z0-9]+$/i.test(u.pathname) ? u.pathname : '/index.html';
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + file + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(await write(u.pathname, req));
    const body = await read(u.pathname, r);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
// The real stall 2 (AtlasTrades), patched.
const stall2 = (patch) => async (p, r) => {
  if (p !== '/api/listings/stall/2') return null;
  const res = await r.fetch();
  const body = await res.json();
  return json(patch(body));
};
const away = (patch) => stall2((s) => Object.assign(s, { away: true, awayUntil: Date.now() + 20 * 86400000 }, patch(s)));

// The page asks for the stall twice (once from its head): let a patched answer
// finish before the page closes, or reading it fails the test that just passed.
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });

test.describe('pass232b · own away stall wording (real jar, writes stubbed)', () => {
  test('the seller on their own away stall is not shown the buyers\' notice', async ({ page }) => {
    await useJar(page, { read: away(() => ({ awayCount: 11, count: 1 })) });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    const title = page.locator('.stall-away-title');
    await expect(title).toBeVisible({ timeout: 20_000 });
    await expect(title).toHaveText(/^You're away · back /);
    const sub = page.locator('.stall-away-sub');
    await expect(sub).toContainText('11 listings are temporarily hidden from buyers');
    await expect(sub).not.toContainText(/their stall|the seller is back/);
  });

  test('the seller\'s own away stall with everything hidden does not tell them to check back', async ({ page }) => {
    await useJar(page, { read: away(() => ({ awayCount: 12, count: 0, listings: [] })) });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    const empty = page.locator('.empty-inline [role="heading"]');
    await expect(empty).toBeVisible({ timeout: 20_000 });
    await expect(empty).not.toContainText(/check back|The seller/);
    await expect(empty).toContainText(/You're away/);
    await expect(page.locator('.stall-away-title')).toHaveText(/^You're away/);
  });
});

test.describe('pass232b · Contact drawer for a blank Steam name (real jar, writes stubbed)', () => {
  test('the drawer and its toast do not name the seller "@ㅤ"', async ({ page }) => {
    const sent = [];
    await useJar(page, {
      read: stall2((s) => { s.seller.displayName = BLANK; return s; }),
      write: (p, req) => {
        if (p === '/api/support/tickets') { sent.push(req.postDataJSON()); return json({ id: 9901, status: 'OPEN' }); }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: /Contact$/ }).click({ timeout: 20_000 });
    const drawer = page.getByRole('dialog', { name: 'Contact this seller', exact: true });
    await expect(drawer).toBeVisible();
    await drawer.getByRole('textbox').fill('Is the watch still available?');
    await drawer.getByRole('button', { name: /^Send/ }).click();
    await expect(page.getByText(/Message to this seller sent through support/).first()).toBeVisible({ timeout: 8000 });
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).not.toContain(BLANK);
  });
});
