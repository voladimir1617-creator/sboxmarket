// @ts-check
// A browser that blocks site data throws on the very name localStorage. The site
// must still open for a visitor, and what one account left here is not the next one's.
const { test, expect } = require('@playwright/test');

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const user = (id) => ({ id, displayName: 'user' + id, role: 'USER', signedIn: true, sessionEpoch: 0 });

const block = () => {
  for (const name of ['localStorage', 'sessionStorage']) {
    Object.defineProperty(window, name, { configurable: true, get() { throw new DOMException('Access is denied for this document.', 'SecurityError'); } });
  }
};
/** Every write refused, as when the storage is full. */
const full = () => { Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }; };

const PAGES = ['/', '/market', '/item/1', '/cart', '/watchlist', '/database', '/loadout', '/settings', '/faq', '/sell', '/wallet', '/profile', '/buy-orders', '/support', '/stall/2'];
for (const [what, script] of Object.entries({ blocked: block, full })) {
  test(`with storage ${what} every main page opens for a visitor`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(page.url() + ' ' + e.message));
    await page.addInitScript(script);
    for (const path of PAGES) {
      await page.goto(path);
      await expect(page.locator('.steam-btn').first(), path).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('.err-shell'), path).toHaveCount(0);
      await expect(page.locator('#main'), path).toBeVisible();
    }
    expect(errors).toEqual([]);
  });
}

test('with storage blocked the settings hold until a reload, and Settings says so', async ({ page }) => {
  await page.addInitScript(block);
  await page.goto('/settings');
  await page.getByRole('switch', { name: /Reduce motion/i }).or(page.getByLabel(/Reduce motion/i)).first().click();
  await expect(page.getByText(/the change lasts until you reload/)).toBeVisible();
  await expect(page.locator('html')).toHaveClass(/reduce-motion/);
});

test('with cookies blocked Sign in says what is wrong instead of going to Steam', async ({ page }) => {
  await page.addInitScript(block);
  await page.addInitScript(() => Object.defineProperty(document, 'cookie', { get: () => '', set: () => {} }));
  let asked = 0;
  await page.route('**/api/auth/steam/login*', (r) => { asked++; return r.abort(); });
  await page.goto('/market');
  await page.locator('.steam-btn').first().click();
  await expect(page.getByText(/Your browser blocks cookies for this site/)).toBeVisible();
  expect(asked).toBe(0);
});

/** Signed in as user 9 with what is kept in the browser. */
async function asNine(page, kept, session = {}) {
  await page.addInitScript(([l, s]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('sb_cookie_consent', 'all');
    for (const [k, v] of Object.entries(l)) localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
    for (const [k, v] of Object.entries(s)) sessionStorage.setItem(k, JSON.stringify(v));
  }, [kept, session]);
  const sent = [];
  await page.route('**/api/**', (r) => {
    if (r.request().method() === 'GET') return r.fulfill(json({}));
    sent.push([new URL(r.request().url()).pathname, r.request().postData() || '']);
    return r.fulfill(json({ ids: [], entries: [] }));
  });
  const get = (re, body) => page.route(re, (r) => (r.request().method() === 'GET' ? r.fulfill(json(body)) : r.fallback()));
  await get('**/api/auth/steam/me', user(9));
  await get('**/api/wallet', { id: 1, balance: 100, currency: 'USD' });
  await get(/\/api\/loadouts(\/.*)?(\?.*)?$/, []);
  await get(/\/api\/(listings|items|watchlist|cart|saved-searches)(\?.*)?$/, []);
  return sent;
}

for (const [who, uid, count] of [['the account that typed it', 9, 1], ['nobody else', 8, 0]]) {
  test(`a loadout name kept by an expired session comes back for ${who}`, async ({ page }) => {
    await asNine(page, {}, { sb_loadout_create_unsent: { uid, name: 'My secret set' } });
    await page.goto('/loadout');
    await expect(page.locator('.steam-btn')).toHaveCount(0);
    await page.waitForTimeout(800);
    expect(await page.locator('input').evaluateAll((all) => all.filter((x) => x.value === 'My secret set').length)).toBe(count);
  });
}

const LEFT = {
  sb_cart: [{ id: 70, itemId: 5, name: 'Left behind', price: 5 }], sb_watchlist: [5], sb_watchlist_alerts: { 5: 3 }, sb_watchlist_snap: { 5: 9 },
  sb_saved_searches: [{ id: 's1', name: 'Left search' }], sb_recent_searches: ['left words'], sb_recently_viewed: [{ id: 5, name: 'Left item' }],
  'sb_cart_synced:8': '1', 'sb_watchlist_synced:8': '1', 'sb_saved_searches_synced:8': '1',
};
test('what an ended session left here is not merged into the next account', async ({ page }) => {
  const sent = await asNine(page, { ...LEFT, sb_owner: '8' });
  await page.goto('/market');
  await expect.poll(() => sent.filter(([p]) => /\/bulk/.test(p)).length).toBeGreaterThan(2);
  expect(sent.filter(([, body]) => /70|Left|"?itemIds"?:\[5/.test(body))).toEqual([]);
  const now = await page.evaluate(() => ({ ...localStorage }));
  expect(now.sb_owner).toBe('9');
  for (const k of ['sb_cart', 'sb_watchlist', 'sb_saved_searches']) expect(now[k] || '[]', k).toBe('[]');
  for (const k of ['sb_watchlist_alerts', 'sb_recent_searches', 'sb_recently_viewed', 'sb_cart_synced:8']) expect(now[k], k).toBeUndefined();
});

test('the same account signing back in, and a guest signing in, keep theirs', async ({ page }) => {
  for (const owner of ['9', null]) {
    await page.goto('about:blank');
    const p = await page.context().newPage();
    const sent = await asNine(p, owner ? { ...LEFT, sb_owner: owner } : LEFT);
    if (!owner) await p.addInitScript(() => { if (!sessionStorage.getItem('g')) { sessionStorage.setItem('g', '1'); localStorage.removeItem('sb_owner'); localStorage.removeItem('sb_cart_synced:9'); } });
    await p.goto('/market');
    await expect.poll(() => sent.some(([path, body]) => /cart/.test(path) && /70/.test(body))).toBe(true);
    expect(await p.evaluate(() => localStorage.getItem('sb_recent_searches'))).toContain('left words');
    await p.close();
  }
});
