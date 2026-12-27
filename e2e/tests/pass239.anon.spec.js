// @ts-check
const { test, expect } = require('@playwright/test');
const { gate } = require('./steady');

// Defect pass 239: the Item Database page's keyboard focus.
//  - Back from an item opened off the list left focus on <body>; a keyboard
//    user started again from the top of the page.
//  - A Retry that failed again left focus in the search box (where the
//    loading rows had sent it), not on the new Retry.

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
    const body = await read(u.pathname, req, r);
    return body ? r.fulfill(body) : r.fallback();
  });
}

test.describe('pass239 · Item Database focus (real jar, writes stubbed)', () => {
  test('Back from an item opened off the list focuses that item\'s name link', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/db`);
    const link = page.locator('.db-table a.db-name').nth(5);
    await expect(link).toBeVisible({ timeout: 20_000 });
    const href = await link.getAttribute('href');
    await link.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${href}$`));
    await page.goBack();
    await expect(page.locator(`.db-table a.db-name[href="${href}"]`)).toBeFocused();
  });

  test('a Retry that fails again leaves focus on the new Retry, not the search box', async ({ page }) => {
    let answered = Promise.resolve();
    await useJar(page, {
      read: async (p) => {
        if (p !== '/api/database') return null;
        await answered;
        return json({ error: 'down' }, 503);
      },
    });
    await page.goto(`${JAR}/db`);
    const retry = page.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible({ timeout: 20_000 });
    await retry.focus();
    const again = gate();
    answered = again.wait;
    await page.keyboard.press('Enter');
    // The loading rows show, then the panel comes back.
    await expect(page.getByRole('status', { name: 'Loading database' })).toBeVisible();
    again.open();
    await expect(retry).toBeVisible();
    await expect(retry).toBeFocused();
    await expect(page.getByRole('searchbox', { name: 'Search items in catalogue' })).not.toBeFocused();
  });
});
