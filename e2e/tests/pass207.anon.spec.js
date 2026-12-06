// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 207.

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


// Defect pass 207 (Settings appearance switches, Personal Info switches).
// - Settings > High contrast / Reduce motion changed in one tab: another tab
//   left open on any page but Settings kept the old look until reloaded
//   (only an open Settings page followed the change).
// - Holding Space (or Enter) on a Settings switch flipped it on every key
//   repeat, so it ended wherever the repeats left it; a checkbox flips once.
//   The Personal Info Email notifications and Anonymous shop switches did
//   the same and sent a save for each repeat that came after an answer.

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
// Press and hold: the first keydown, then three auto-repeats, then keyup.
async function hold(page, key) {
  for (let i = 0; i < 4; i++) await page.keyboard.down(key);
  await page.keyboard.up(key);
}

test.describe('pass207 · Settings appearance across tabs (real jar)', () => {
  test('High contrast and Reduce motion turned on in Settings reach a tab left open on Help', async ({ page, context }) => {
    await useJar(page);
    await signIn(page, 3);
    await page.goto(`${JAR}/help`);
    await expect(page.getByRole('searchbox', { name: /^Search frequently asked questions$/ })).toBeVisible({ timeout: 20_000 });
    const html = page.locator('html');
    await expect(html).not.toHaveClass(/high-contrast/);
    const settings = await context.newPage();
    await useJar(settings);
    await settings.goto(`${JAR}/settings`);
    const contrast = settings.getByRole('switch', { name: /^High contrast$/ });
    await contrast.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await contrast.click();
    await expect(contrast).toHaveAttribute('aria-checked', 'true');
    await expect(html).toHaveClass(/high-contrast/);
    await settings.getByRole('switch', { name: /^Reduce motion$/ }).click();
    await expect(html).toHaveClass(/reduce-motion/);
    // ...and back off again.
    await contrast.click();
    await expect(html).not.toHaveClass(/high-contrast/);
    await expect(html).toHaveClass(/reduce-motion/);
  });
});

test.describe('pass207 · switches held down (real jar, writes stubbed)', () => {
  test('holding Space on Settings > Reduce motion turns it on once', async ({ page }) => {
    await useJar(page);
    await signIn(page, 3);
    await page.goto(`${JAR}/settings`);
    const sw = page.getByRole('switch', { name: /^Reduce motion$/ });
    await sw.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await expect(sw).toHaveAttribute('aria-checked', 'false');
    await sw.focus();
    await hold(page, ' ');
    await expect(sw).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('html')).toHaveClass(/reduce-motion/);
    await expect(sw).toBeFocused();
    // A second, separate press still turns it off.
    await page.keyboard.press(' ');
    await expect(sw).toHaveAttribute('aria-checked', 'false');
  });

  test('holding Space on Personal Info > Anonymous shop saves it once', async ({ page }) => {
    const puts = [];
    await useJar(page, {
      write: async (p, req) => {
        if (p === '/api/profile/anonymous-shop') { puts.push(JSON.parse(req.postData() || '{}').enabled); return json({ anonymousShop: puts[puts.length - 1] }); }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const sw = page.getByRole('switch', { name: /^Anonymous shop$/ });
    await sw.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await expect(sw).toHaveAttribute('aria-checked', 'false');
    await sw.focus();
    // The first save answers before the key repeats.
    await page.keyboard.down(' ');
    await expect.poll(() => puts.length).toBe(1);
    await later(300);
    await page.keyboard.down(' ');
    await page.keyboard.down(' ');
    await page.keyboard.up(' ');
    await later(400);
    expect(puts).toEqual([true]);
    await expect(sw).toHaveAttribute('aria-checked', 'true');
  });
});
