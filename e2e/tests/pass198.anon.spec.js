// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 198.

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


// Defect pass 198: on another seller's stall, Block then a quick Unblock
// sent two stall re-reads; the slower first one (still "blocked") landed
// last and brought back the banner and the Blocked button.


const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed so no server data changes.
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
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(json({}));
    return r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);

test.describe('pass198 · stall block late answers (real jar)', () => {
  test('a slow re-read after Block does not undo a later Unblock', async ({ page }) => {
    await useJar(page);
    await signIn(page, 2);
    // Seller 3's real stall. The block and unblock are stubbed; each re-read
    // after one answers with the block state of that moment, the first slowly.
    let writes = 0, rereads = 0;
    await page.route(`${JAR}/api/profile/blocks/3`, (r) => { writes++; return r.fulfill(json({})); });
    await page.route(`${JAR}/api/listings/stall/3`, async (r) => {
      const w = writes;
      if (w === 0) return r.fallback();
      rereads++;
      const real = await (await r.fetch()).json();
      if (w === 1) await new Promise((ok) => setTimeout(ok, 1500));
      return r.fulfill(json({ ...real, blockedByViewer: w === 1 }));
    });
    await page.goto(`${JAR}/stall/3`);
    const block = page.getByRole('button', { name: /^Block$/ });
    await block.click();
    const blocked = page.getByRole('button', { name: /^Blocked$/ });
    await expect(blocked).toBeVisible();
    await blocked.click();
    await expect(block).toBeVisible();
    // The slow first re-read lands after the unblock's own.
    await expect.poll(() => rereads).toBe(2);
    await page.waitForTimeout(1800);
    await expect(block).toBeVisible();
    await expect(page.getByText(/You.ve blocked this seller/)).toHaveCount(0);
  });
});
