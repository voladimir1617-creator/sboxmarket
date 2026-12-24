// @ts-check
const { test, expect } = require('@playwright/test');
const { confirmAll } = require('./ask');

// Defect pass 242: Profile → Personal Info. Sync Now said "try again in a
// minute" for every refused request; a throttled Sync Now left Last Steam
// Sync showing the old time beside "Just synced"; Last Steam Sync read
// "Never" while the profile loaded; a refused account-deletion request toasted
// a bare reason; Security activity gave no exact time for an event.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
  await confirmAll(page);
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
    if (req.method() !== 'GET') return r.fulfill(await write(u.pathname, req));
    const body = await read(u.pathname, req, r);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
const row = (page, label) => page.locator('.profile-row').filter({ has: page.locator('.profile-row-label', { hasText: label }) });
async function personal(page) {
  await signIn(page, 2);
  await page.goto(`${JAR}/profile/personal`);
  await expect(row(page, 'Last Steam Sync')).toBeVisible({ timeout: 20_000 });
}

test.describe('pass242 · Profile Personal Info (real jar, writes stubbed)', () => {
  test('Sync Now refused by the server says why, not "try again in a minute"', async ({ page }) => {
    await useJar(page, {
      write: (p) => (p === '/api/steam/sync'
        ? json({ code: 'CSRF_MISMATCH', message: 'Missing or invalid CSRF token. Refresh the page and try again.' }, 403)
        : json({ ok: true })),
    });
    await personal(page);
    await expect(row(page, 'Last Steam Sync')).not.toContainText('…');
    await page.getByRole('button', { name: 'Sync Now' }).click();
    await expect(page.getByText(/Could not sync your profile from Steam\. Missing or invalid CSRF token\. Refresh the page/)).toBeVisible();
  });

  test('a throttled Sync Now shows the sync that just ran in Last Steam Sync', async ({ page }) => {
    let syncedAt = 0;
    await useJar(page, {
      // The sync that ran elsewhere is what the profile re-read reports.
      read: async (p, req, r) => {
        if (p !== '/api/profile/me' || !syncedAt) return null;
        const body = await (await r.fetch()).json();
        body.user.lastSyncedAt = syncedAt;
        return json(body);
      },
      write: (p) => {
        if (p !== '/api/steam/sync') return json({ ok: true });
        syncedAt = Date.now() - 5000;
        return json({ ok: true, throttled: true, lastSyncedAt: syncedAt, inventorySize: 0, retryInSec: 10 });
      },
    });
    await personal(page);
    await expect(row(page, 'Last Steam Sync')).not.toContainText('…');
    await expect(row(page, 'Last Steam Sync')).not.toContainText(/just now/i);
    await page.getByRole('button', { name: 'Sync Now' }).click();
    await expect(page.getByText(/Just synced — try again in 10s/)).toBeVisible();
    await expect(row(page, 'Last Steam Sync')).toContainText(/just now/i);
  });

  test('Last Steam Sync does not read "Never" while the profile loads', async ({ page }) => {
    let held = true;
    await useJar(page, {
      // The profile read is held until the row has been checked.
      read: async (p) => { for (let i = 0; p === '/api/profile/me' && held && i < 100; i++) await later(100); return null; },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/profile/personal`);
    const sync = row(page, 'Last Steam Sync');
    await expect(sync).toBeVisible({ timeout: 20_000 });
    await expect(sync).toContainText('…');
    await expect(sync).not.toContainText('Never');
    held = false;
    await expect(sync).toContainText(/ago|just now/i);
  });

  test('a refused account-deletion request says what failed', async ({ page }) => {
    await useJar(page, {
      write: (p) => (p === '/api/profile/delete-account'
        ? json({ code: 'OPEN_TRADES', message: 'Resolve your open trades first.' }, 400)
        : json({ ok: true })),
    });
    await personal(page);
    await page.getByRole('button', { name: 'Delete account' }).click();
    await expect(page.getByText('Could not request account deletion. Resolve your open trades first.')).toBeVisible();
  });

  test('Security activity gives each event its exact time', async ({ page }) => {
    const at = Date.now() - 3 * 864e5;
    await useJar(page, {
      read: (p) => (p === '/api/profile/security-activity'
        ? json([{ id: 1, eventType: 'API_KEY_MINTED', summary: 'Key bot-7 minted', createdAt: at, actorIsStaff: false }])
        : null),
    });
    await personal(page);
    await page.getByRole('button', { name: 'Show recent security events' }).click();
    const list = page.getByRole('list', { name: 'Security activity' });
    await expect(list).toContainText('API key minted');
    const stamp = list.getByText(/ago$/);
    await expect(stamp).toHaveAttribute('title', await page.evaluate((t) => new Date(t).toLocaleString(), at));
  });
});
