// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 183.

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

// Pass 183: Back/Forward to another loadout drops the last one while the
// new one loads; a bell link to another support ticket does not carry the
// reply typed in the open one.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed so no server data changes.
async function jarContext(browser) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  await context.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await context.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(json({}));
    return r.fallback();
  });
  const page = await context.newPage();
  return { context, page };
}

// What the router's navigate() does: push the URL and tell the app.
async function spaGo(page, path) {
  await page.evaluate((p) => {
    history.pushState({}, '', p);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

test.describe('pass183 · Loadout Back/Forward (real jar, writes stubbed)', () => {
  test('Back to another loadout does not keep showing the one just left while it loads', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.goto(`${JAR}/loadout/1`);
    await expect(page.getByRole('heading', { name: /^Cardboard Connoisseur$/ })).toBeVisible({ timeout: 20_000 });
    await spaGo(page, '/loadout/2');
    await expect(page.getByRole('heading', { name: /^Cybernetic Drifter$/ })).toBeVisible({ timeout: 20_000 });
    // Hold loadout 1's read until the check below is done.
    let release;
    const gate = new Promise((ok) => { release = ok; });
    await context.route(`${JAR}/api/loadouts/1`, async (r) => { await gate; return r.fallback(); });
    await page.goBack();
    await expect(page).toHaveURL(/\/loadout\/1$/);
    // Loadout 2's name, owner and Favorite button must not stand in for loadout 1.
    await expect(page.getByRole('heading', { name: /^Cybernetic Drifter$/ })).toHaveCount(0);
    await expect(page.locator('.loadout-action-row')).toHaveCount(0);
    release();
    await expect(page.getByRole('heading', { name: /^Cardboard Connoisseur$/ })).toBeVisible({ timeout: 20_000 });
    await context.close();
  });
});

test.describe('pass183 · Support reply draft per ticket (real jar, tickets stubbed)', () => {
  test('a bell link to another ticket opens it with an empty reply box', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=2&next=/`);
    // No ticket may be filed on the shared server; the two threads are stubbed reads.
    const ticket = (id, subject) => ({ id, subject, category: 'OTHER', status: 'WAITING_STAFF', updatedAt: Date.now() - 60_000 });
    const tickets = [ticket(11, 'Eleven subject'), ticket(12, 'Twelve subject')];
    await context.route(`${JAR}/api/support/tickets`, (r) => (r.request().method() === 'GET' ? r.fulfill(json(tickets)) : r.fallback()));
    await context.route(new RegExp('/api/support/tickets/1[12]$'), (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const id = Number(r.request().url().match(/(\d+)$/)[1]);
      return r.fulfill(json({
        ticket: tickets.find(t => t.id === id),
        messages: [{ id: id * 10, author: 'USER', authorName: 'me', body: 'Message in ' + id, createdAt: Date.now() - 60_000 }]
      }));
    });
    await page.goto(`${JAR}/support`);
    await page.getByRole('button', { name: /^Open ticket #11/ }).click({ timeout: 20_000 });
    await expect(page.getByRole('heading', { name: /#11 · Eleven subject/ })).toBeVisible();
    const box = page.getByRole('textbox', { name: /^Reply to support$/ });
    await box.fill('Meant for ticket eleven');
    // The "staff replied" bell row for ticket 12 links to /support?ticket=12.
    await spaGo(page, '/support?ticket=12');
    await expect(page.getByRole('heading', { name: /#12 · Twelve subject/ })).toBeVisible();
    await expect(box).toHaveValue('');
    await context.close();
  });
});
