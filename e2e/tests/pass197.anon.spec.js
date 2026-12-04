// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 197.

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


// Pass 197: the Loadout Lab editor let late answers land in the wrong place.
// A slot lock (or Generate) that answered after the owner left the loadout
// toasted "Hats slot unlocked." over the item page they had moved to, and
// two quick slot picks re-read the loadout twice: the slower, older read
// landed last and showed the second saved slot as empty again.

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

// Signed in as user 2, who owns the (stubbed) loadout #9001; the slot
// picker pool and the item page are the jar's own catalogue.
async function ownLoadout(page, slots, getDelay = () => 0) {
  await useJar(page);
  await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=2&next=/`);
  const me = await (await page.request.get(`${JAR}/api/auth/steam/me`)).json();
  await page.route(`${JAR}/api/loadouts/9001`, (r) => {
    const body = {
      loadout: { id: 9001, ownerUserId: me.id, ownerName: me.displayName, name: 'Pass197 Kit', visibility: 'PRIVATE', favorites: 0, totalValue: 1 },
      slots: Object.entries(slots).map(([slot, it]) => ({ slot, itemId: it.id, itemName: it.name, currentPrice: it.lowestPrice, locked: !!it.locked })),
    };
    const d = getDelay(Object.keys(body.slots.length ? slots : {}));
    return new Promise((ok) => setTimeout(ok, d)).then(() => r.fulfill(json(body)));
  });
}

test.describe('pass197 · Loadout Lab late answers (real jar)', () => {
  test('a slot lock that answers after leaving does not toast over the item page', async ({ page }) => {
    const db = await (await page.request.get(`${JAR}/api/database?limit=500&sort=most_traded`)).json();
    const hat = db.items.find((i) => i.category === 'Hats');
    await ownLoadout(page, { Hats: hat });
    // Every toast text that shows, however briefly.
    await page.addInitScript(() => {
      window.__seen = [];
      new MutationObserver(() => window.__seen.push(document.body.innerText.match(/Hats slot \w+/g) || []))
        .observe(document, { childList: true, subtree: true, characterData: true });
    });
    await page.route(`${JAR}/api/loadouts/9001/slot/*/lock`, (r) =>
      new Promise((ok) => setTimeout(ok, 1200)).then(() => r.fulfill(json({ locked: true }))));
    await page.goto(`${JAR}/loadout/9001`);
    await page.getByRole('button', { name: 'Lock Hats slot' }).click();
    await page.getByRole('group', { name: 'Hats' }).getByRole('link', { name: hat.name }).click();
    await expect(page).toHaveURL(/\/item\/\d+/);
    await page.evaluate(() => { window.__seen = []; });
    await page.waitForTimeout(2000);
    expect(await page.evaluate(() => window.__seen.flat())).toEqual([]);
  });

  test('two quick slot picks keep both saved slots on screen', async ({ page }) => {
    const db = await (await page.request.get(`${JAR}/api/database?limit=500&sort=most_traded`)).json();
    const hat = db.items.find((i) => i.category === 'Hats');
    const jacket = db.items.find((i) => i.category === 'Jackets');
    const slots = {};
    // A read taken after the first pick only (Hats saved, Jackets not yet) is slow.
    await ownLoadout(page, slots, (keys) => (keys.join() === 'Hats' ? 1500 : 0));
    await page.route(`${JAR}/api/loadouts/9001/slot/*`, (r) => {
      const slot = decodeURIComponent(new URL(r.request().url()).pathname.split('/').pop());
      const id = JSON.parse(r.request().postData() || '{}').itemId;
      slots[slot] = db.items.find((i) => i.id === id);
      return r.fulfill(json({ ok: true }));
    });
    await page.goto(`${JAR}/loadout/9001`);
    await page.getByRole('button', { name: 'Add an item to the Hats slot' }).click();
    await page.getByRole('button', { name: new RegExp(`^Add ${hat.name} to the Hats slot`) }).click();
    await page.getByRole('button', { name: 'Add an item to the Jackets slot' }).click();
    await page.getByRole('button', { name: new RegExp(`^Add ${jacket.name} to the Jackets slot`) }).click();
    await expect(page.getByRole('group', { name: 'Jackets' }).getByRole('link', { name: jacket.name })).toBeVisible();
    // Past the slow first re-read: it must not put the Jackets slot back to empty.
    await page.waitForTimeout(2000);
    await expect(page.getByRole('group', { name: 'Jackets' }).getByRole('link', { name: jacket.name })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Hats' }).getByRole('link', { name: hat.name })).toBeVisible();
  });
});
