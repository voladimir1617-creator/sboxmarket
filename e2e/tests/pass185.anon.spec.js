// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 185.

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

// Pass 185: a loadout save (favorite, slot lock, visibility) that answers
// after Back / Forward to another loadout no longer paints the old loadout
// over the one now on screen.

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

// Two frames: long enough for React to commit a response that has landed.
const settle = (page) => page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok))));

test.describe('pass185 · Loadout saves stay with their loadout (real jar, favorite stubbed)', () => {
  test('a Favorite that answers after moving to another loadout does not mark that one', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=2&next=/`);
    const first = await (await page.request.get(`${JAR}/api/loadouts/1`)).json();
    const second = await (await page.request.get(`${JAR}/api/loadouts/2`)).json();
    test.skip(!first?.loadout || !second?.loadout, 'needs seeded loadouts 1 and 2');
    let release;
    const gate = new Promise((ok) => { release = ok; });
    let asked = false;
    await context.route(/\/api\/loadouts\/1\/favorite$/, async (r) => {
      asked = true;
      await gate;
      const on = !first.favorited;
      return r.fulfill(json({ favorited: on, favorites: Math.max(0, Number(first.loadout.favorites || 0) + (on ? 1 : -1)) }));
    });
    await page.goto(`${JAR}/loadout/1`);
    await expect(page.getByRole('heading', { name: first.loadout.name })).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: /Favorite/ }).click();
    await expect.poll(() => asked).toBe(true);
    await spaGo(page, '/loadout/2');
    await expect(page.getByRole('heading', { name: second.loadout.name })).toBeVisible({ timeout: 20_000 });
    const answered = page.waitForResponse((res) => /\/api\/loadouts\/1\/favorite$/.test(res.url()));
    release();
    await (await answered).finished();
    await settle(page);
    const fav = page.getByRole('button', { name: /Favorite/ });
    // Loadout 2 keeps its own state: the answer was about loadout 1.
    await expect(fav).toHaveAttribute('aria-pressed', String(!!second.favorited));
    await expect(fav).toHaveText(second.favorited ? /♥ Favorited/ : /♡ Favorite/);
    await expect(page.locator('.loadout-action-row')).toContainText(Number(second.loadout.favorites || 0).toLocaleString('en-US') + (Number(second.loadout.favorites) === 1 ? ' favorite' : ' favorites'));
    await context.close();
  });
});

const slotRow = (loadoutId, locked) => ({ id: loadoutId * 10, loadoutId, slot: 'Hats', itemId: 1, itemName: 'Kit Hat', itemEmoji: '', snapshotPrice: 1, currentPrice: 1, locked });
const owned = (id, name, extra = {}) => ({
  loadout: { id, ownerUserId: ME.id, ownerName: ME.displayName, name, description: '', visibility: 'PUBLIC', totalValue: 1, favorites: 0, createdAt: Date.now(), updatedAt: Date.now(), ...extra },
  slots: [slotRow(id, false)], favorited: false
});

async function ownLoadouts(page) {
  await signedIn(page);
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  const store = { 11: owned(11, 'Alpha kit'), 12: owned(12, 'Bravo kit') };
  await page.route(/\/api\/loadouts\/(mine|discover|favorites)(\?.*)?$/, (r) => r.fulfill(json([])));
  await page.route(/\/api\/loadouts\/1[12]$/, (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const id = Number(new URL(r.request().url()).pathname.split('/').pop());
    return r.fulfill(json(store[id]));
  });
  return store;
}

test.describe('pass185 · Owner loadout saves stay with their loadout (stubbed)', () => {
  test('a slot lock that answers after Back/Forward does not bring the old loadout back', async ({ page }) => {
    const store = await ownLoadouts(page);
    let release;
    const gate = new Promise((ok) => { release = ok; });
    let asked = false;
    await page.route(/\/api\/loadouts\/11\/slot\/Hats\/lock$/, async (r) => {
      asked = true;
      await gate;
      store[11] = { ...store[11], slots: [slotRow(11, true)] };
      return r.fulfill(json({ slot: 'Hats', locked: true }));
    });
    await page.goto('/loadout/11');
    await expect(page.getByRole('heading', { name: 'Alpha kit' })).toBeVisible();
    await page.getByRole('button', { name: 'Lock Hats slot' }).click();
    await expect.poll(() => asked).toBe(true);
    await spaGo(page, '/loadout/12');
    await expect(page.getByRole('heading', { name: 'Bravo kit' })).toBeVisible();
    const reread = page.waitForResponse((res) => /\/api\/loadouts\/11$/.test(new URL(res.url()).pathname));
    release();
    await (await reread).finished();
    await settle(page);
    await expect(page.getByRole('heading', { name: 'Bravo kit' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Alpha kit' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Lock Hats slot' })).toBeVisible();
  });

  test('a visibility change that answers after Back/Forward does not flip the other loadout', async ({ page }) => {
    await ownLoadouts(page);
    let release;
    const gate = new Promise((ok) => { release = ok; });
    let asked = false;
    await page.route(/\/api\/loadouts\/11$/, async (r) => {
      if (r.request().method() === 'GET') return r.fallback();
      asked = true;
      await gate;
      return r.fulfill(json({ id: 11, visibility: 'PRIVATE' }));
    });
    await page.goto('/loadout/11');
    await expect(page.getByRole('heading', { name: 'Alpha kit' })).toBeVisible();
    await page.getByRole('button', { name: 'Public', exact: true }).click();
    await expect.poll(() => asked).toBe(true);
    await spaGo(page, '/loadout/12');
    await expect(page.getByRole('heading', { name: 'Bravo kit' })).toBeVisible();
    const answered = page.waitForResponse((res) => /\/api\/loadouts\/11$/.test(new URL(res.url()).pathname) && res.request().method() !== 'GET');
    release();
    await (await answered).finished();
    await settle(page);
    await expect(page.getByRole('button', { name: 'Public', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Private', exact: true })).toHaveCount(0);
  });
  test('a rename that answers after Back/Forward does not rename the other loadout', async ({ page }) => {
    await ownLoadouts(page);
    let release;
    const gate = new Promise((ok) => { release = ok; });
    let asked = false;
    await page.route(/\/api\/loadouts\/11$/, async (r) => {
      if (r.request().method() === 'GET') return r.fallback();
      asked = true;
      await gate;
      return r.fulfill(json({ id: 11, name: 'Alpha renamed' }));
    });
    await page.goto('/loadout/11');
    await expect(page.getByRole('heading', { name: 'Alpha kit' })).toBeVisible();
    await page.getByRole('button', { name: /Rename/ }).click();
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await box.fill('Alpha renamed');
    await box.press('Enter');
    await expect.poll(() => asked).toBe(true);
    await spaGo(page, '/loadout/12');
    await expect(page.getByRole('heading', { name: 'Bravo kit' })).toBeVisible();
    const answered = page.waitForResponse((res) => /\/api\/loadouts\/11$/.test(new URL(res.url()).pathname) && res.request().method() !== 'GET');
    release();
    await (await answered).finished();
    await settle(page);
    await expect(page.getByRole('heading', { name: 'Bravo kit' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Alpha renamed' })).toHaveCount(0);
  });
});
