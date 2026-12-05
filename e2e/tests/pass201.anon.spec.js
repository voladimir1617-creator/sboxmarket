// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 201.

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


// Defect pass 201.
// - Personal Info "Sellers you follow" / "Blocked users": two quick removals
//   handed focus one row too far (the second answer used the click-time list).
// - Help Center: Back to a search entry re-opened the search's best match
//   instead of the answer the user had open there.
// - Stall: a report or Contact message that answered after its drawer was
//   closed and reopened closed the new drawer and threw away what was typed.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Real jar for reads; every write is stubbed (answered after `writeDelay`),
// so no server data changes. `reads` overrides a few GETs the seed lacks.
async function useJar(page, { reads = {}, writeDelay = () => 0, writes = [] } = {}) {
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
    if (req.method() !== 'GET') {
      writes.push(u.pathname);
      await later(writeDelay(u.pathname));
      return r.fulfill(json({ id: 9001, ok: true }));
    }
    if (reads[u.pathname]) return r.fulfill(json(reads[u.pathname]));
    return r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);

test.describe('pass201 · Personal Info list focus after quick removals (real jar)', () => {
  test('two quick unfollows, then two quick unblocks, leave focus on the next row', async ({ page }) => {
    const follows = [701, 702, 703, 704].map((s, i) => ({ id: 11 + i, sellerUserId: s, notificationsMuted: false }));
    const blocks = [801, 802, 803, 804].map((s) => ({ blockedUserId: s, displayName: 'Blocked' + s }));
    await useJar(page, {
      reads: {
        '/api/follows': follows,
        '/api/sellers/names': { 701: 'Atlas', 702: 'Pixel', 703: 'Crane', 704: 'Delta' },
        '/api/profile/blocks': { items: blocks },
      },
      // The second removal answers after the first one.
      writeDelay: (p) => (/\/(701|801)$/.test(p) ? 600 : /\/(702|802)$/.test(p) ? 1300 : 0),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const follow = page.getByRole('list', { name: 'Sellers you follow' });
    await follow.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await follow.getByRole('button', { name: 'Unfollow Atlas' }).click();
    await follow.getByRole('button', { name: 'Unfollow Pixel' }).click();
    await expect(follow.getByRole('button', { name: /^Unfollow (Atlas|Pixel)$/ })).toHaveCount(0);
    await expect(follow.getByRole('button', { name: 'Unfollow Crane' })).toBeFocused();

    const blocked = page.getByRole('list', { name: 'Blocked users' });
    await blocked.scrollIntoViewIfNeeded();
    await blocked.getByRole('button', { name: 'Unblock Blocked801' }).click();
    await blocked.getByRole('button', { name: 'Unblock Blocked802' }).click();
    await expect(blocked.getByRole('button', { name: /^Unblock Blocked80[12]$/ })).toHaveCount(0);
    await expect(blocked.getByRole('button', { name: 'Unblock Blocked803' })).toBeFocused();
  });
});

test.describe('pass201 · Help Center Back (real jar)', () => {
  test('Back to a search reopens the answer that was open there', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help?q=auction`);
    const best = page.getByRole('button', { name: /run an auction/ });
    await expect(best).toHaveAttribute('aria-expanded', 'true', { timeout: 20_000 });
    const other = page.getByRole('button', { name: /^How do auctions work/ });
    await other.click();
    await expect(other).toHaveAttribute('aria-expanded', 'true');
    // The g h shortcut opens a bare /help while this page stays mounted.
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.keyboard.press('g');
    await page.keyboard.press('h');
    await expect(page).toHaveURL(/\/help$/);
    await page.goBack();
    await expect(page).toHaveURL(/q=auction/);
    await expect(other).toHaveAttribute('aria-expanded', 'true');
    await expect(best).toHaveAttribute('aria-expanded', 'false');
    await expect(other).toBeInViewport();
  });
});

test.describe('pass201 · Stall Contact drawer reopened while sending (real jar, writes stubbed)', () => {
  test('a Contact message that answers after Contact closed and reopened keeps the new text', async ({ page }) => {
    const writes = [];
    await useJar(page, { writes, writeDelay: (p) => (p === '/api/support/tickets' ? 1200 : 0) });
    await signIn(page, 3);
    await page.goto(`${JAR}/stall/2`);
    const contact = page.getByRole('button', { name: 'Contact', exact: true });
    await contact.click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Message to support about this seller' });
    await box.fill('Is the hat still available?');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect.poll(() => writes.filter((p) => p === '/api/support/tickets').length).toBe(1);
    await contact.click();
    await contact.click();
    await box.fill('And the matching boots?');
    await expect(page.getByText(/Message to @AtlasTrades sent/)).toBeVisible();
    await expect(box).toHaveValue('And the matching boots?');
  });

});
