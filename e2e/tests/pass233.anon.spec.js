// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 233: My Stall's away-mode controls and Share stall.
// A failed away switch or return date said only the server's reason; Set
// dropped the date that failed, sent dates past the 90-day limit to the
// server, and closed with nothing saved on an empty box; a second Share
// stall copy lost its "Copied" flash early.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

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
// Away mode on with no return date, whatever the seed says.
const awayOn = (p) => (p === '/api/listings/away' ? json({ hidden: true, until: null }) : null);
// YYYY-MM-DD `days` from now in the browser's own time zone, as the picker reads it.
const ymdIn = (page, days) => page.evaluate((n) => {
  const d = new Date(Date.now() + n * 86400000);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}, days);

test.describe('pass233 · My Stall away mode and Share stall (real jar, writes stubbed)', () => {
  test('a failed Away switch says away mode did not turn on', async ({ page }) => {
    await useJar(page, {
      write: (p) => (p === '/api/listings/away'
        ? json({ error: 'Internal error', message: 'Internal error', correlationId: 'abcdef123456' }, 500)
        : json({ ok: true })),
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/me/stall`);
    const sw = page.getByRole('switch', { name: 'Away mode (hide all listings)' });
    await expect(sw).toHaveAttribute('aria-checked', 'false', { timeout: 20_000 });
    await sw.click();
    await expect(page.getByText(/Could not turn on away mode\. Internal error · ref abcdef12/)).toBeVisible();
    await expect(sw).toHaveAttribute('aria-checked', 'false');
  });

  test('a failed return date names what failed and keeps the date picked', async ({ page }) => {
    const sent = [];
    await useJar(page, {
      read: awayOn,
      write: (p, req) => {
        if (p === '/api/listings/away') sent.push(req.postDataJSON());
        return p === '/api/listings/away'
          ? json({ error: 'Database busy · ref 0badf00d', message: 'Internal error', code: 'SERVER_ERROR' }, 500)
          : json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/me/stall`);
    await page.getByRole('button', { name: 'Schedule return' }).click({ timeout: 20_000 });
    const day = await ymdIn(page, 10);
    const date = page.getByLabel('Stall return date');
    await date.fill(day);
    await page.getByRole('button', { name: 'Set', exact: true }).click();
    await expect(page.getByText(/Could not schedule your return for .+\. Database busy · ref 0badf00d/)).toBeVisible();
    expect(sent).toHaveLength(1);
    // The picker is back on the date that failed, ready for another Set.
    await expect(date).toHaveValue(day);
    await expect(date).toBeFocused();
    await expect(page.getByText(/^Returns /)).toHaveCount(0);
  });

  test('a typed date past the 90-day limit is caught before it is sent', async ({ page }) => {
    const sent = [];
    await useJar(page, {
      read: awayOn,
      write: (p, req) => {
        if (p === '/api/listings/away') sent.push(req.postDataJSON());
        return json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/me/stall`);
    await page.getByRole('button', { name: 'Schedule return' }).click({ timeout: 20_000 });
    const date = page.getByLabel('Stall return date');
    const day = await ymdIn(page, 150);
    await date.fill(day);
    await page.getByRole('button', { name: 'Set', exact: true }).click();
    await expect(page.getByText('Pick a date within 90 days')).toBeVisible();
    await later(300);
    expect(sent).toEqual([]);
    await expect(date).toHaveValue(day);
  });

  test('Set on an emptied date box says so instead of closing as if saved', async ({ page }) => {
    const sent = [];
    await useJar(page, {
      read: awayOn,
      write: (p, req) => {
        if (p === '/api/listings/away') sent.push(req.postDataJSON());
        return json({ ok: true });
      },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/me/stall`);
    await page.getByRole('button', { name: 'Schedule return' }).click({ timeout: 20_000 });
    const date = page.getByLabel('Stall return date');
    await date.fill('');
    await page.getByRole('button', { name: 'Set', exact: true }).click();
    await expect(page.getByText('Pick a return date')).toBeVisible();
    await expect(date).toBeVisible();
    expect(sent).toEqual([]);
  });

  test('a second Share stall copy keeps "Copied" up for its full time', async ({ page }) => {
    await page.addInitScript(() => {
      try {
        Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });
      } catch (_) {}
    });
    await useJar(page);
    await signIn(page, 2);
    await page.goto(`${JAR}/me/stall`);
    const share = page.locator('.stall-toolbar button', { hasText: /^(Share stall|Copied)$/ });
    await share.click({ timeout: 20_000 });
    await expect(share).toHaveText('Copied');
    await later(1000);
    await share.click();
    // 1.7s after the first copy, 0.7s after the second.
    await later(700);
    await expect(share).toHaveText('Copied', { timeout: 100 });
    await expect(share).toHaveText('Share stall', { timeout: 3000 });
  });
});
