// @ts-check
const { test, expect } = require('@playwright/test');
const { confirmAll } = require('./ask');

// Defect pass 243: My Stall's type filter, Share stall, Cancel all and Back.
// Real jar for reads (seller 2, AtlasTrades); every write is stubbed.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
  await confirmAll(page);
  await page.addInitScript(() => {
    try { localStorage.setItem('sb_cookie_consent', 'all'); localStorage.removeItem('sb_mystall_filter'); } catch (_) {}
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

test.describe('pass243 · My Stall (real jar, writes stubbed)', () => {
  test('type filter: a Hidden chip whose last listing was shown does not come back on the next Hide', async ({ page }) => {
    const hidden = new Set();
    let ids = null;
    let total = 0;
    await useJar(page, {
      read: async (p, req, r) => {
        if (p !== '/api/listings/my-stall') return null;
        const res = await r.fetch();
        const rows = await res.json();
        if (!ids) {
          ids = rows.filter((l) => l.listingType !== 'AUCTION').map((l) => l.id);
          total = rows.length;
          hidden.add(ids[0]);
        }
        return { status: 200, contentType: 'application/json', headers: { 'X-Total-Count': String(rows.length) },
          body: JSON.stringify(rows.map((l) => ({ ...l, hidden: hidden.has(l.id) }))) };
      },
      write: async (p, req) => {
        const m = p.match(/^\/api\/listings\/(\d+)\/stall$/);
        if (m) {
          const id = Number(m[1]);
          if (req.postDataJSON().hidden) hidden.add(id); else hidden.delete(id);
          return json({ id, hidden: hidden.has(id) });
        }
        return json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/me/stall`);
    const rows = page.locator('.stall-row');
    await page.getByRole('button', { name: /^Hidden 1$/ }).click({ timeout: 20_000 });
    await expect(rows).toHaveCount(1);
    await rows.first().getByRole('button', { name: /^Show / }).click();
    await expect(rows).toHaveCount(total);
    // Hiding another listing keeps the whole list the seller is looking at.
    await page.locator(`.stall-row[data-listing-id="${ids[1]}"]`).getByRole('button', { name: /^Hide / }).click();
    await expect(page.getByRole('button', { name: /^Hidden 1$/ })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(rows).toHaveCount(total);
    await expect(page.getByRole('button', { name: /^All \d/ })).toHaveAttribute('aria-pressed', 'true');
  });

  test('empty stall: Back from Open the database focuses that link again', async ({ page }) => {
    await useJar(page, {
      read: (p) => (p === '/api/listings/my-stall'
        ? { status: 200, contentType: 'application/json', headers: { 'X-Total-Count': '0' }, body: '[]' } : null),
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/me/stall`);
    await page.getByRole('link', { name: 'Open the database' }).click({ timeout: 20_000 });
    await page.waitForURL(/\/db/);
    await page.goBack();
    await expect(page.getByRole('link', { name: 'Open the database' })).toBeFocused({ timeout: 8000 });
  });

  test('Share stall: a blank Steam name is not shared as "\'s stall"', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'share', { configurable: true, value: async (d) => { window.__shared = d; } });
    });
    await useJar(page, {
      read: async (p, req, r) => {
        if (p !== '/api/auth/steam/me') return null;
        const me = await (await r.fetch()).json();
        return json({ ...me, displayName: 'ㅤ​' });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/me/stall`);
    await page.getByRole('button', { name: 'Share stall' }).click({ timeout: 20_000 });
    await expect.poll(() => page.evaluate(() => window.__shared && window.__shared.title)).toMatch(/^My \S+ stall$/);
    expect(await page.evaluate(() => window.__shared.text)).toMatch(/^Browse my /);
  });

  test('Cancel all: a refused bulk cancel says what failed and why', async ({ page }) => {
    await useJar(page, {
      write: (p, req) => (p === '/api/listings/my-stall' && req.method() === 'DELETE'
        ? json({ code: 'INTERNAL_ERROR', message: 'Internal error · ref e2e243' }, 500)
        : json({ ok: true })),
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/me/stall`);
    await page.locator('summary', { hasText: /^More$/ }).click({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Cancel all' }).click({ timeout: 20_000 });
    await expect(page.locator('.sale-toast.err').first())
      .toContainText('Could not cancel your listings. Internal error · ref e2e243', { timeout: 8000 });
  });
});
