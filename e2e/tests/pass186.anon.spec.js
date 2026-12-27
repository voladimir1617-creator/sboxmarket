// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 186.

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

// Pass 186: saves that answer after moving on name what they saved and leave
// the page now on screen alone; field errors clear once the field changes.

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

function gate() {
  let release;
  const wait = new Promise((ok) => { release = ok; });
  return { wait, release };
}

test.describe('pass186 · Stall review form after moving to another stall (real jar, review POST stubbed)', () => {
  test('a review that answers after opening another stall keeps that stall.s form and names its seller', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=4&next=/`);
    const a = await (await page.request.get(`${JAR}/api/listings/stall/2`)).json();
    const b = await (await page.request.get(`${JAR}/api/listings/stall/3`)).json();
    test.skip(!a?.seller?.displayName || !b?.seller?.displayName, 'needs seeded stalls 2 and 3');
    // Only the eligibility reads are made up: the seed has no settled trades.
    await context.route(/\/api\/reviews\/eligible\/2(\?.*)?$/, (r) => r.fulfill(json([{ tradeId: 9101, itemName: 'Alpha Hat', price: 1, settledAt: Date.now(), reviewed: false }])));
    await context.route(/\/api\/reviews\/eligible\/3(\?.*)?$/, (r) => r.fulfill(json([{ tradeId: 9102, itemName: 'Bravo Coat', price: 1, settledAt: Date.now(), reviewed: false }])));
    const g = gate();
    let asked = false;
    await context.route(/\/api\/reviews$/, async (r) => {
      if (r.request().method() !== 'POST') return r.fallback();
      asked = true;
      await g.wait;
      return r.fulfill(json({ id: 9201, rating: 5 }));
    });
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: /^Write review$/ }).click({ timeout: 20_000 });
    await page.getByRole('button', { name: '5 stars' }).click();
    await page.getByRole('button', { name: 'Submit review' }).click();
    await expect.poll(() => asked).toBe(true);
    await spaGo(page, '/stall/3');
    await page.getByRole('button', { name: /^Write review$/ }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Review comment (optional)' });
    await box.fill('Bravo draft');
    const answered = page.waitForResponse((res) => /\/api\/reviews$/.test(new URL(res.url()).pathname));
    g.release();
    await (await answered).finished();
    await settle(page);
    // The form open on the second stall is still there with its text.
    await expect(box).toBeVisible();
    await expect(box).toHaveValue('Bravo draft');
    await expect(page.locator('.sale-toast').filter({ hasText: /Review posted/ })).toContainText(a.seller.displayName);
    await context.close();
  });
});

test.describe('pass186 · Stall field errors clear once the field changes (real jar)', () => {
  test('"Type a bio first" leaves the bio box once a bio is typed', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=2&next=/`);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: '+ Add a bio' }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Stall bio' });
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(box).toHaveAttribute('aria-invalid', 'true');
    await box.fill('Fast trades, evenings.');
    await expect(box).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('alert').filter({ hasText: /Type a bio first/ })).toHaveCount(0);
    await context.close();
  });

  test('a refused seller reply stops marking the reply box once it is edited', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=2&next=/`);
    // The seed has no reviews; one made-up review gives the reply box a row.
    await context.route(/\/api\/reviews\/user\/2(\?.*)?$/, (r) => r.fulfill(json([
      { id: 9301, rating: 5, comment: 'fast and friendly', createdAt: Date.now() - 3600e3, fromDisplayName: 'erin', sellerReply: 'Thanks!' }])));
    await context.route(/\/api\/reviews\/9301\/reply$/, (r) => r.fulfill(json({ error: 'Reply service is down' }, 500)));
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: /Edit reply to erin/ }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Public reply to this review' });
    await box.fill('Thanks again');
    await page.getByRole('button', { name: 'Post reply' }).click();
    await expect(box).toHaveAttribute('aria-invalid', 'true');
    await box.fill('Thanks again, erin');
    await expect(box).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('alert').filter({ hasText: /Reply service is down/ })).toHaveCount(0);
    await context.close();
  });
});

test.describe('pass186 · Support new ticket (real jar, no ticket is sent)', () => {
  test('the Report a Bug link fills the form without the blank-field marks of the last Submit', async ({ browser }) => {
    const { context, page } = await jarContext(browser);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=2&next=/`);
    await page.goto(`${JAR}/support`);
    await page.getByRole('button', { name: '+ New Ticket' }).first().click({ timeout: 20_000 });
    const subject = page.getByRole('textbox', { name: 'Ticket subject' });
    const body = page.getByRole('textbox', { name: 'Ticket message body' });
    await page.getByRole('button', { name: 'Submit Ticket' }).click();
    await expect(subject).toHaveAttribute('aria-invalid', 'true');
    await expect(body).toHaveAttribute('aria-invalid', 'true');
    // Where the footer's Report a Bug link goes (the router's navigate()).
    await spaGo(page, '/support?topic=bug');
    await expect(subject).toHaveValue('Bug report');
    await expect(body).toHaveValue(/What happened\?/);
    await expect(subject).not.toHaveAttribute('aria-invalid', 'true');
    await expect(body).not.toHaveAttribute('aria-invalid', 'true');
    await context.close();
  });
});

const slotRow = (loadoutId) => ({ id: loadoutId * 10, loadoutId, slot: 'Hats', itemId: 1, itemName: 'Kit Hat', itemEmoji: '', snapshotPrice: 1, currentPrice: 1, locked: false });
const owned = (id, name) => ({
  loadout: { id, ownerUserId: ME.id, ownerName: ME.displayName, name, description: '', visibility: 'PUBLIC', totalValue: 1, favorites: 0, createdAt: Date.now(), updatedAt: Date.now() },
  slots: [slotRow(id)], favorited: false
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
}

async function gatedPut(page, reply) {
  const g = gate();
  const state = { asked: false };
  await page.route(/\/api\/loadouts\/11$/, async (r) => {
    if (r.request().method() === 'GET') return r.fallback();
    state.asked = true;
    await g.wait;
    return r.fulfill(json(reply));
  });
  return { release: g.release, state };
}

const putAnswered = (page) => page.waitForResponse((res) => /\/api\/loadouts\/11$/.test(new URL(res.url()).pathname) && res.request().method() !== 'GET');

test.describe('pass186 · Loadout saves that answer after Back/Forward (stubbed)', () => {
  test('the visibility toast names the loadout it changed', async ({ page }) => {
    await ownLoadouts(page);
    const put = await gatedPut(page, { id: 11, visibility: 'PRIVATE' });
    await page.goto('/loadout/11');
    await expect(page.getByRole('heading', { name: 'Alpha kit' })).toBeVisible();
    await page.getByRole('button', { name: 'Public', exact: true }).click();
    await expect.poll(() => put.state.asked).toBe(true);
    await spaGo(page, '/loadout/12');
    await expect(page.getByRole('heading', { name: 'Bravo kit' })).toBeVisible();
    const answered = putAnswered(page);
    put.release();
    await (await answered).finished();
    await settle(page);
    await expect(page.locator('.sale-toast').filter({ hasText: /PRIVATE/ })).toContainText('Alpha kit');
  });

  test('a rename that answers late keeps the rename box opened on the other loadout', async ({ page }) => {
    await ownLoadouts(page);
    const put = await gatedPut(page, { id: 11, name: 'Alpha renamed' });
    await page.goto('/loadout/11');
    await expect(page.getByRole('heading', { name: 'Alpha kit' })).toBeVisible();
    await page.getByRole('button', { name: /Rename/ }).click();
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await box.fill('Alpha renamed');
    await box.press('Enter');
    await expect.poll(() => put.state.asked).toBe(true);
    await spaGo(page, '/loadout/12');
    await expect(page.getByRole('heading', { name: 'Bravo kit' })).toBeVisible();
    await page.getByRole('button', { name: /Rename/ }).click();
    await box.fill('Bravo draft');
    const answered = putAnswered(page);
    put.release();
    await (await answered).finished();
    await settle(page);
    await expect(box).toBeVisible();
    await expect(box).toHaveValue('Bravo draft');
    await expect(page.locator('.sale-toast').filter({ hasText: /renamed/ })).toContainText('Alpha renamed');
  });
});
