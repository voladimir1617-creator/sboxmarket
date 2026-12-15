// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 230c: the Database table headers and pager.
// - The Views header's tooltip read "Lifetime GET /api/items/{id} hits".
// - Next to a page that failed to load took the pager away with the focused
//   button, and keyboard focus fell to <body> instead of the Retry button.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null } = {}) {
  await page.addInitScript(() => {
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    const body = await read(u.pathname, u);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const header = (page, name) => page.getByRole('columnheader', { name, exact: true });

test.describe('pass230c · Database headers and pager (real jar, writes stubbed)', () => {
  test('the Views header tooltip is in plain words, not an API path', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db`);
    const views = header(page, 'Views');
    await expect(views).toBeVisible({ timeout: 20_000 });
    await expect(views).not.toHaveAttribute('title', /\/api\/|GET /);
  });

  test('Next to a page that fails to load leaves focus on Retry, not the page body', async ({ page }) => {
    await useJar(page, {
      read: (p, u) => (p === '/api/database' && Number(u.searchParams.get('offset')) > 0
        ? json({ error: 'boom' }, 500) : null),
    });
    await page.goto(`${JAR}/db`);
    const next = page.getByRole('button', { name: 'Next →' });
    await expect(next).toBeEnabled({ timeout: 20_000 });
    await next.focus();
    await page.keyboard.press('Enter');
    const retry = page.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    await expect(retry).toBeFocused();
  });
});
