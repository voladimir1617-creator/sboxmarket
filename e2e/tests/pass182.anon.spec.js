// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 182.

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

// Pass 182: bad loadout/stall ids reach their not-found state; a notification
// action on an expired session takes the signed-out path.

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

test.describe('pass182 · bad deep-link ids (real jar, writes stubbed)', () => {
  test('/loadout/0 says the loadout does not exist instead of a bare "0"', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.goto(`${JAR}/loadout/0`);
    await expect(page.getByRole('heading', { name: 'Loadout not found' })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.loadout-action-row')).toHaveCount(0);
    await expect(page.getByText(/Loadout #0 doesn.t exist/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Browse public loadouts' })).toBeVisible();
    // The tab is not named after a loadout the URL did not ask for.
    await expect(page).not.toHaveTitle(/Cardboard Connoisseur/);
    await context.close();
  });

  test('/loadout/<id too long for the server> reaches the not-found notice, not "Couldn.t load"', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.goto(`${JAR}/loadout/99999999999999999999`);
    // Settled: either the not-found panel or the error panel.
    await expect(page.locator('.empty-state-title').first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Loadout #99999999999999999999 doesn.t exist/)).toBeVisible();
    await expect(page.getByText(/Couldn.t load this loadout/)).toHaveCount(0);
    await context.close();
  });

  test('/stall/<id too long for the server> shows Stall not found, not a Retry panel', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.goto(`${JAR}/stall/99999999999999999999`);
    await expect(page.getByText(/This seller doesn.t exist|Couldn.t load this stall/).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/This seller doesn.t exist/)).toBeVisible();
    await expect(page.getByText(/Couldn.t load this stall/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Retry$/ })).toHaveCount(0);
    await context.close();
  });
});

test.describe('pass182 · notification actions after the session ended (real jar, writes stubbed)', () => {
  const NOTE = { id: 18201, kind: 'SYSTEM', title: 'Pass 182 ping', body: 'Hello there', read: true, createdAt: Date.now() - 60_000 };

  async function openSignedIn(browser) {
    const { context, page } = await jarContext(browser);
    await expect(async () => {
      await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
      expect((await (await page.request.get(`${JAR}/api/auth/steam/me`)).json()).id).toBe(3);
    }).toPass({ timeout: 15_000 });
    let expired = false;
    // The list is stubbed (the seed has no notifications); the rest is the jar.
    await page.route(`${JAR}/api/notifications`, (r) => r.fulfill(json({ items: [NOTE], unread: 0 })));
    await page.route(`${JAR}/api/auth/steam/me`, (r) => expired ? r.fulfill(json({ error: 'unauthorized' }, 401)) : r.fallback());
    const expire = () => { expired = true; };
    return { context, page, expire };
  }

  test('Delete on an expired session signs the page out instead of "try again"', async ({ browser }) => {
    const { context, page, expire } = await openSignedIn(browser);
    await page.route(`${JAR}/api/notifications/${NOTE.id}`, (r) => {
      if (r.request().method() !== 'DELETE') return r.fallback();
      expire();
      return r.fulfill(json({ error: 'Not signed in' }, 401));
    });
    await page.goto(`${JAR}/notifications`);
    await expect(page.locator('[aria-label^="User menu"]')).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: /^Delete this notification: Pass 182 ping/ }).click();
    await expect(page.getByRole('heading', { name: /^Sign in required$/ })).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[aria-label^="User menu"]')).toHaveCount(0);
    await context.close();
  });

  test('Mark as unread on an expired session signs the page out too', async ({ browser }) => {
    const { context, page, expire } = await openSignedIn(browser);
    await page.route(`${JAR}/api/notifications/${NOTE.id}/unread`, (r) => {
      expire();
      return r.fulfill(json({ error: 'Not signed in' }, 401));
    });
    await page.goto(`${JAR}/notifications`);
    await expect(page.locator('[aria-label^="User menu"]')).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: /^Mark as unread/ }).click();
    await expect(page.getByRole('heading', { name: /^Sign in required$/ })).toBeVisible({ timeout: 5000 });
    await context.close();
  });
});
