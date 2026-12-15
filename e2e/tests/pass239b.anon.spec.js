// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 239b: Settings > Mute notification types when the browser
// cannot save. The chip turned to "Muted · …" and the toast said the change
// lasted until a reload, but the bell and the Notifications page read the
// mutes from storage, so the muted rows kept showing. The chip now stays as
// it was and the toast says nothing changed.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null } = {}) {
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
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    const body = await read(u.pathname, req);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);

test.describe('pass239b · Settings mutes when browser storage is full (real jar, writes stubbed)', () => {
  test('Settings: a mute the browser cannot save leaves the chip unmuted and the bell unchanged', async ({ page }) => {
    page.on('pageerror', () => {});
    await page.addInitScript(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (window.__storageFull) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        return set.call(this, k, v);
      };
    });
    const rows = [1, 2, 3].map((i) => ({ id: 900 + i, kind: 'DEPOSIT_COMPLETE', title: 'Deposit ' + i, message: 'x', read: false, createdAt: Date.now() - i * 60_000 }));
    await useJar(page, {
      read: (p) => (p === '/api/notifications' ? json({ items: rows, unread: 3 })
        : p === '/api/notifications/unread-count' ? json({ unread: 3 }) : null),
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/settings`);
    const chip = page.getByRole('group', { name: 'Mute notification types' }).getByRole('button', { name: /Wallet/ });
    await expect(chip).toHaveAttribute('aria-pressed', 'false', { timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Notifications (3 unread)' })).toBeVisible();
    await page.evaluate(() => { window.__storageFull = true; });
    await chip.click();
    await expect(page.locator('.toast-stack')).toContainText(/notification mutes/);
    // The bell still counts the wallet rows, so the chip must not say Muted...
    await expect(page.getByRole('button', { name: 'Notifications (3 unread)' })).toBeVisible();
    await expect(chip).toHaveAttribute('aria-pressed', 'false');
    await expect(chip).toHaveText('Wallet');
    // ...and the toast does not promise the mute lasts until a reload.
    await expect(page.locator('.toast-stack')).toContainText(/nothing changed/);
    await expect(page.locator('.toast-stack')).not.toContainText(/lasts until you reload/);
  });

});
