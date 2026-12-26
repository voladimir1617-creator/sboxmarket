// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 229b: the Status page and the Settings page's own switches.
// - Status: a failed probe said only DOWN/DEGRADED with the row's usual
//   description, never why (HTTP status, no answer); the Price refresh row
//   printed its endpoint twice.
// - Settings: un-muting a notification type played the "new notification"
//   ding for rows that were already there; a switch whose browser-storage
//   write failed took the whole page down to the error screen.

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

test.describe('pass229b · Status page probes, Settings switches (real jar, writes stubbed)', () => {
  test('Status: a failed probe says why it failed', async ({ page }) => {
    await useJar(page, {
      read: (p) => (p === '/api/ready' ? json({ status: 'DOWN' }, 503)
        : p === '/api/listings/ending-soon' ? json({ error: 'slow down' }, 429) : null),
    });
    await page.route(`${JAR}/api/health/cookie-aware`, (r) => r.abort('connectionrefused'));
    await page.goto(`${JAR}/status.html`);
    const row = (name) => page.locator('.status-row').filter({ has: page.getByRole('heading', { name, exact: true }) });
    await expect(row('Database')).toContainText('DOWN', { timeout: 15_000 });
    await expect(row('Database').locator('.status-row-sub')).toContainText('error 503');
    await expect(row('Auctions').locator('.status-row-sub')).toContainText('error 429');
    await expect(row('Sign-in').locator('.status-row-sub')).toContainText(/could not be reached/i);
    // A healthy row keeps its usual description.
    await expect(row('API').locator('.status-row-sub')).toContainText('The service behind every page');
  });

  test('Status: the Price refresh row describes itself once, without its endpoint', async ({ page }) => {
    await useJar(page, {
      read: (p) => (p === '/api/items/price-refresh-status' ? json({ floor: { finishedAt: 0 }, serverNow: Date.now() }) : null),
    });
    await page.goto(`${JAR}/status.html`);
    const sub = page.locator('.status-row').filter({ has: page.getByRole('heading', { name: 'Price refresh' }) }).locator('.status-row-sub');
    await expect(sub).toContainText('answered in', { timeout: 15_000 });
    const text = await sub.innerText();
    expect((text.match(/Lowest prices, checked every minute/g) || []).length).toBe(1);
    expect(text).not.toContain('/api/');
  });

  test('Settings: un-muting a notification type does not play the new-notification ding', async ({ page }) => {
    await page.addInitScript(() => {
      try { localStorage.setItem('sb_mute_kinds', JSON.stringify(['WALLET'])); } catch (_) {}
      // A stand-in AudioContext that counts the tones the ding would play.
      window.__dings = 0;
      const node = () => ({ connect: (n) => n || node(), start() { window.__dings++; }, stop() {},
        type: '', frequency: { setValueAtTime() {} }, gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} } });
      window.AudioContext = class { constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
        resume() { return Promise.resolve(); } createOscillator() { return node(); } createGain() { return node(); } };
    });
    const rows = [1, 2, 3].map((i) => ({ id: 900 + i, kind: 'DEPOSIT_COMPLETE', title: 'Deposit ' + i, message: 'x', read: false, createdAt: Date.now() - i * 60_000 }));
    await useJar(page, {
      read: (p) => (p === '/api/notifications' ? json({ items: rows, unread: 3 })
        : p === '/api/notifications/unread-count' ? json({ unread: 3 }) : null),
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/settings`);
    const chip = page.getByRole('group', { name: 'Mute notification types' }).getByRole('button', { name: /Wallet/ });
    await expect(chip).toHaveAttribute('aria-pressed', 'true', { timeout: 20_000 });
    await page.waitForTimeout(500);
    await chip.click();
    await expect(chip).toHaveAttribute('aria-pressed', 'false');
    // The bell now counts the three rows that were already there...
    await expect(page.getByRole('button', { name: 'Notifications (3 unread)' })).toBeVisible();
    await page.waitForTimeout(500);
    // ...but none of them is new, so nothing dings.
    expect(await page.evaluate(() => window.__dings)).toBe(0);
  });

  test('Settings: a switch whose browser save fails keeps the page and says so', async ({ page }) => {
    page.on('pageerror', () => {});
    await page.addInitScript(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (window.__storageFull) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        return set.call(this, k, v);
      };
    });
    await useJar(page);
    await signIn(page, 2);
    await page.goto(`${JAR}/settings`);
    const rm = page.getByRole('switch', { name: 'Reduce motion' });
    await expect(rm).toHaveAttribute('aria-checked', 'false', { timeout: 20_000 });
    await page.evaluate(() => { window.__storageFull = true; });
    await rm.click();
    await expect(page.locator('.toast-stack')).toContainText(/Reduce motion/);
    await expect(rm).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('html')).toHaveClass(/reduce-motion/);
    await page.getByRole('switch', { name: 'Sound effects' }).press('Space');
    await expect(page.getByRole('switch', { name: 'Sound effects' })).toHaveAttribute('aria-checked', 'false');
    await expect(page.locator('.toast-stack')).toContainText(/Sound effects/);
  });
});
