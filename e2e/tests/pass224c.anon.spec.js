// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 224c: a trade notification's /profile?tab=trades link opened the
// Trades tab under the tab title "Profile", and on a phone the API reference
// split its error codes mid-word ("INVALID_A" / "PI_KEY").

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page) {
  await page.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      // App routes (no file extension) are the SPA shell.
      const file = /\.[a-z0-9]+$/i.test(u.pathname) ? u.pathname : '/index.html';
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + file + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    return r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
// The bell's "(N) " unread prefix may sit in front of any title.
const titled = (base) => new RegExp('^(\\(\\d+\\+?\\)\\s+)?' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$');

test.describe('pass224c · Profile ?tab= titles and API reference error codes (real jar, writes stubbed)', () => {
  test('a /profile?tab=trades link names the Trades tab in the page title', async ({ page }) => {
    await useJar(page);
    await signIn(page, 3);
    await page.goto(`${JAR}/profile?tab=trades`);
    await expect(page.locator('#profile-tab-trades')).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
    await expect(page).toHaveTitle(titled('Trades · Profile · SkinBox'));
  });

  test('following a ?tab=trades link from the Profile overview retitles the page', async ({ page }) => {
    await useJar(page);
    await signIn(page, 3);
    await page.goto(`${JAR}/profile`);
    await expect(page.locator('#profile-tab-personal')).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
    await expect(page).toHaveTitle(titled('Profile · SkinBox'));
    // What a trade notification's click does: navigate() to its path.
    await page.evaluate(() => { history.pushState({}, '', '/profile?tab=trades'); dispatchEvent(new PopStateEvent('popstate')); });
    await expect(page.locator('#profile-tab-trades')).toHaveAttribute('aria-selected', 'true');
    await expect(page).toHaveTitle(titled('Trades · Profile · SkinBox'));
    // Back to the bare overview: the title follows.
    await page.goBack();
    await expect(page.locator('#profile-tab-personal')).toHaveAttribute('aria-selected', 'true');
    await expect(page).toHaveTitle(titled('Profile · SkinBox'));
  });

  test('on a phone the API reference breaks error codes only between words', async ({ page }) => {
    await useJar(page);
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`${JAR}/api-reference.html`);
    const codes = page.locator('table[aria-labelledby="errors"] td code, table[aria-labelledby="scopes"] td code');
    await expect(codes.filter({ hasText: 'INVALID_API_KEY' })).toBeVisible();
    // Every line break inside a code falls right after an underscore.
    const badBreaks = await codes.evaluateAll((els) => els.filter((el) => /^[A-Z_]+$/.test(el.textContent)).flatMap((el) => {
      const chars = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        for (let i = 0; i < n.data.length; i++) {
          const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 1);
          chars.push({ ch: n.data[i], top: Math.round(r.getBoundingClientRect().top) });
        }
      }
      const bad = [];
      for (let i = 1; i < chars.length; i++) {
        if (chars[i].top > chars[i - 1].top + 2 && chars[i - 1].ch !== '_') bad.push(el.textContent + ' @' + i);
      }
      return bad;
    }));
    expect(badBreaks).toEqual([]);
    // The codes still read and copy as one token each.
    await expect(page.locator('tr[data-error="401 INVALID_API_KEY"] code')).toHaveText('INVALID_API_KEY');
  });
});
