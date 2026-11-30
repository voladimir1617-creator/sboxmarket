// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 179.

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

// Pass 179: Personal Info "Sellers you follow" mute controls.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

const FOLLOWS = [
  { id: 11, sellerUserId: 701, notificationsMuted: false },
  { id: 12, sellerUserId: 702, notificationsMuted: false },
];
const NAMES = { 701: 'AtlasTrades', 702: 'PixelPusher' };

// Real jar, signed in as user 3. Only the follows list (seed has none) and
// every write are stubbed; everything else is the live server.
async function onJar(page, patches) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      return r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) });
    }
    if (req.method() !== 'GET') {
      if (/\/api\/follows\/.*mute/.test(u.pathname)) {
        patches.push({ path: u.pathname, body: req.postDataJSON() });
        await new Promise((ok) => setTimeout(ok, 800));
        return r.fulfill(json({ ok: true }));
      }
      return r.fulfill(json({}));
    }
    if (u.pathname === '/api/follows') return r.fulfill(json(FOLLOWS));
    if (u.pathname === '/api/sellers/names') return r.fulfill(json(NAMES));
    return r.fallback();
  });
  await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
  await page.goto(`${JAR}/profile/personal`);
}

test.describe('pass179 · Personal Info follow mutes (real jar, writes stubbed)', () => {
  test('double-clicking Mute all sends one mute, not a mute then an unmute', async ({ page }) => {
    const patches = [];
    await onJar(page, patches);
    const btn = page.getByRole('button', { name: /Mute all$/ });
    await btn.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await btn.dblclick();
    await expect.poll(() => patches.length).toBeGreaterThan(0);
    // Both PATCHes would be out within the 800ms the first one is held.
    await page.waitForTimeout(1500);
    expect(patches.map((p) => p.body.muted)).toEqual([true]);
    // A press after the answer is a new request: the latch has let go.
    const unmute = page.getByRole('button', { name: /Unmute all$/ });
    await expect(unmute).toBeVisible();
    await unmute.click();
    await expect.poll(() => patches.map((p) => p.body.muted)).toEqual([true, false]);
  });

  test('double-clicking one seller mute sends one mute', async ({ page }) => {
    const patches = [];
    await onJar(page, patches);
    const btn = page.getByRole('button', { name: /^Mute new-listing pings from AtlasTrades$/ });
    await btn.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await btn.dblclick();
    await expect.poll(() => patches.length).toBeGreaterThan(0);
    await page.waitForTimeout(1500);
    expect(patches).toEqual([{ path: '/api/follows/701/mute', body: { muted: true } }]);
    await expect(page.getByRole('button', { name: /^New-listing pings from AtlasTrades muted/ })).toBeVisible();
  });
});

test.describe('pass179 · Mute all name (stubbed)', () => {
  test('the Mute all button reads "Mute all", without the bell emoji, and keeps it on screen', async ({ page }) => {
    await signedIn(page);
    await page.route('**/api/follows?**', (r) => r.fulfill(json(FOLLOWS)));
    await page.route('**/api/sellers/names?**', (r) => r.fulfill(json(NAMES)));
    await page.route('**/api/follows/mute-all', slow({ ok: true }, 100));
    await page.goto('/profile/personal');
    const btn = page.getByRole('button', { name: 'Mute all', exact: true });
    await expect(btn).toBeVisible({ timeout: 20_000 });
    await expect(btn).toHaveText(/🔕\s?Mute all/);
    await btn.click();
    await expect(page.getByRole('button', { name: 'Unmute all', exact: true })).toBeVisible();
  });
});
