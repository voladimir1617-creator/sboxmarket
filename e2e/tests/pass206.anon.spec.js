// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 206.

const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const slow = (body, ms = 800) => (r) => new Promise((ok) => setTimeout(ok, ms)).then(() => r.fulfill(json(body)));

async function signedIn(page) {
  await page.addInitScript(() => { window.confirm = () => true; });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}
async function asAdmin(page) {
  await signedIn(page);
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
}


// Defect pass 206 (Following / Blocked lists and the seller stall).
// - Stall "You've blocked this seller" banner: Unblock disabled itself while
//   it asked, which dropped keyboard focus to <body>, for good when it failed.
// - Unblocking from Profile > Personal Info, then opening that stall within
//   30s, showed the "You've blocked this seller" banner and a "Blocked"
//   button again: the stall read came from the browser's 30s cache.
// - Stall reviews Retry: a slow Retry on one stall left the next stall's
//   Retry disabled and deaf until the first one answered.
// - Following: a "Mute all" that failed put back a seller unfollowed while
//   it was out.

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
    const body = await read(u.pathname, req);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
// The jar's stall 2 (AtlasTrades), with the viewer's block flag set by the test.
async function stallTwo(page, req, blocked) {
  const b = await (await page.request.get(req.url())).json();
  b.blockedByViewer = blocked;
  return b;
}
// In-app navigation, as a link does.
const go = (page, path) => page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate', { state: {} })); }, path);

test.describe('pass206 · stall blocked banner (real jar, unblock stubbed)', () => {
  test('a failed banner Unblock keeps keyboard focus on Unblock', async ({ page }) => {
    await useJar(page, {
      read: async (p, req) => (p === '/api/listings/stall/2' ? json(await stallTwo(page, req, true)) : null),
      write: async () => { await later(800); return json({ error: 'Could not unblock right now.', code: 'BLOCK_FAILED' }, 400); },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/2`);
    await expect(page.getByText(/You.ve blocked this seller/)).toBeVisible({ timeout: 20_000 });
    const unblock = page.getByRole('button', { name: 'Unblock', exact: true });
    await unblock.focus();
    await page.keyboard.press('Enter');
    await expect(unblock).toBeFocused();
    await expect(page.getByText(/Could not unblock right now/)).toBeVisible();
    await expect(unblock).toBeFocused();
    await expect(unblock).not.toHaveAttribute('aria-disabled', 'true');
  });

  test('a stall opened right after unblocking it from Profile shows it unblocked', async ({ page }) => {
    // The stall read is browser-cached for 30s (private, max-age=30). Routing
    // turns Chrome's cache off, so this one stands in for it: a read that does
    // not ask for a fresh copy (fetch cache 'reload' / 'no-cache' / 'no-store')
    // gets the copy from within the last 30s.
    await page.addInitScript(() => {
      const orig = window.fetch;
      window.fetch = (input, init) => {
        const mode = init && init.cache;
        if (mode === 'reload' || mode === 'no-cache' || mode === 'no-store') {
          init = { ...init, headers: { ...(init.headers || {}), 'x-test-fresh': '1' } };
        }
        return orig.call(window, input, init);
      };
    });
    let blocked = true;
    let cached = null;
    await useJar(page, {
      read: async (p, req) => {
        if (p === '/api/profile/blocks') return json({ count: blocked ? 1 : 0, items: blocked ? [{ blockedUserId: 2, displayName: 'AtlasTrades' }] : [] });
        if (p === '/api/listings/stall/2') {
          const fresh = (await req.allHeaders())['x-test-fresh'] === '1';
          if (!fresh && cached && Date.now() - cached.at < 30_000) return json(cached.body);
          cached = { at: Date.now(), body: await stallTwo(page, req, blocked) };
          return json(cached.body);
        }
        return null;
      },
      write: async (p, req) => {
        if (p === '/api/profile/blocks/2' && req.method() === 'DELETE') blocked = false;
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/2`);
    await expect(page.getByText(/You.ve blocked this seller/)).toBeVisible({ timeout: 20_000 });
    await go(page, '/profile/personal');
    await page.getByRole('button', { name: 'Unblock AtlasTrades' }).click({ timeout: 20_000 });
    await expect(page.getByText(/@AtlasTrades unblocked/)).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/stall\/2$/);
    await expect(page.locator('[data-block-seller]')).toHaveText(/^Block$/i, { timeout: 20_000 });
    await expect(page.getByText(/You.ve blocked this seller/)).toHaveCount(0);
  });
});

test.describe('pass206 · stall reviews Retry across stalls (real jar, review reads stubbed)', () => {
  test('a slow reviews Retry on one stall leaves the next stall.s Retry working', async ({ page }) => {
    const reads = {};
    await useJar(page, {
      read: async (p) => {
        const m = p.match(/^\/api\/reviews\/user\/(\d+)$/);
        if (!m) return null;
        reads[m[1]] = (reads[m[1]] || 0) + 1;
        // Not a list: the reviews "failed". Stall 2's Retry is slow.
        if (m[1] === '2' && reads[2] > 1) await later(15_000);
        return json({});
      },
    });
    await page.goto(`${JAR}/stall/2`);
    const alert = page.getByRole('alert').filter({ hasText: /Couldn.t load this seller.s reviews/ });
    await alert.getByRole('button', { name: 'Retry' }).click({ timeout: 20_000 });
    await go(page, '/stall/4');
    await expect(page).toHaveTitle(/GhostlyDeals/, { timeout: 20_000 });
    const retry = alert.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    // Stall 2's Retry is still out (15s): this one must not wait for it.
    await expect(retry).not.toHaveAttribute('aria-disabled', 'true', { timeout: 1_000 });
    const before = reads[4] || 0;
    await retry.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => reads[4] || 0, { timeout: 2_000 }).toBe(before + 1);
  });
});

test.describe('pass206 · Following list Mute all (real jar, follows stubbed)', () => {
  test('a failed Mute all does not bring back a seller unfollowed meanwhile', async ({ page }) => {
    let rows = [{ id: 71, sellerUserId: 2, notificationsMuted: false }, { id: 72, sellerUserId: 4, notificationsMuted: false }];
    await useJar(page, {
      read: async (p) => (p === '/api/follows' ? json(rows) : null),
      write: async (p, req) => {
        if (p === '/api/follows/mute-all') { await later(1500); return json({ error: 'Could not mute right now.', code: 'MUTE_FAILED' }, 400); }
        if (p === '/api/follows/2' && req.method() === 'DELETE') { rows = rows.filter((r) => r.sellerUserId !== 2); return json({ ok: true }); }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const list = page.getByRole('list', { name: 'Sellers you follow' });
    await expect(list.getByRole('link', { name: 'AtlasTrades' })).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Mute all' }).click();
    await page.getByRole('button', { name: 'Unfollow AtlasTrades' }).click();
    await expect(page.getByText(/Unfollowed @AtlasTrades/)).toBeVisible();
    await expect(page.getByText(/Could not mute right now/)).toBeVisible();
    await expect(list.getByRole('link', { name: 'GhostlyDeals' })).toBeVisible();
    await expect(list.getByRole('link', { name: 'AtlasTrades' })).toHaveCount(0);
    // GhostlyDeals is loud again, as before the failed Mute all.
    await expect(page.getByRole('button', { name: 'Mute new-listing pings from GhostlyDeals' })).toBeVisible();
  });
});
