// @ts-check
// What one person leaves in a browser, and who gets it next. The accounts are
// held here, so nothing on the test server changes; the market itself is real.
const { test, expect } = require('@playwright/test');
const { answer } = require('./ask');

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const A = 901, B = 902;

/** A browser with accounts A and B behind it; `s.me` is who is signed in. */
async function accounts(context, me = null) {
  const s = { me, of: {} };
  const mine = () => (s.of[s.me] ??= { cart: [], stars: [], searches: [] });
  const union = (a, b) => [...new Set([...a, ...b])];
  await context.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  // The server knows neither account: any other private read is empty, not a 401.
  await context.route('**/api/**', async (r) => {
    try {
      const x = await r.fetch();
      await r.fulfill(s.me && x.status() === 401 ? json([]) : { response: x });
    } catch (_) { /* the page went on */ }
  });
  await context.route(/\/api\/(auth|wallet|cart|watchlist|saved-searches|notifications|profile|admin|csr|offers|bids|trades|buy-orders)([/?].*)?$/, (r) => {
    const q = r.request(), path = new URL(q.url()).pathname.replace('/api/', ''), get = q.method() === 'GET';
    if (path === 'auth/steam/me') {
      return r.fulfill(json(s.me ? { id: s.me, displayName: `user${s.me}`, role: 'USER', signedIn: true, sessionEpoch: 0 } : { signedIn: false }));
    }
    if (/logout/.test(path)) { s.me = null; return r.fulfill(json({ ok: true })); }
    if (path === 'profile/sign-out-everywhere') { s.me = null; return r.fulfill(json({ ok: true })); }
    if (!s.me) return r.fulfill(json({ code: 'UNAUTHORIZED', error: 'Sign in' }, 401));
    if (path === 'wallet') return r.fulfill(json({ id: 1, balance: 100, currency: 'USD' }));
    if (path === 'profile') return r.fulfill(json({ user: { id: s.me, displayName: `user${s.me}` }, stats: {} }));
    const body = get ? null : q.postDataJSON(), m = mine();
    const [what, id] = path.split('/');
    if (what === 'cart' || what === 'watchlist') {
      const key = what === 'cart' ? 'cart' : 'stars';
      if (get) return r.fulfill(json(m[key]));
      if (q.method() === 'DELETE') m[key] = id ? m[key].filter(x => x !== +id) : [];
      else m[key] = union(m[key], id === 'bulk' ? body.ids : [+id]);
      return r.fulfill(json({ ids: m[key] }));
    }
    if (what === 'saved-searches') {
      if (get) return r.fulfill(json(m.searches));
      for (const e of body.entries || [body]) m.searches = [...m.searches.filter(x => x.name !== e.name), { ...e, id: 1000 + m.searches.length }];
      return r.fulfill(json({ entries: m.searches, id: 1 }));
    }
    return r.fulfill(json(get ? [] : {}));
  });
  return s;
}
const names = (s, id) => (s.of[id]?.searches || []).map(x => x.name);
const kept = (page, key) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) || '[]'), key);
const open = async (page, s, url = '/market') => {
  await page.goto(url);
  await expect(page.locator(s.me ? '.user-chip' : '.steam-btn').first()).toBeVisible();
  if (url === '/market') await expect(page.locator('.grid-card').first()).toBeVisible();
};
const star = (page, i) => page.locator('button[title="Add to watchlist"]').nth(i).click();
const add = (page, i) => page.locator('button[title="Add to cart"]').nth(i).click();
async function saveSearch(page, q) {
  const box = page.locator('input[type=search],input[role=combobox]').filter({ visible: true }).first();
  await box.fill(q);
  await box.press('Enter');
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: /save search|^Save/i }).filter({ visible: true }).first().click();
  await page.waitForTimeout(300);
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await kept(page, 'sb_saved_searches')).map(x => x.name).join()).toContain(q);
}
/** A signs in, and leaves a cart row, a star and a search behind when the session ends. */
async function ended(page, s) {
  s.me = A;
  await open(page, s);
  await add(page, 0);
  await star(page, 0);
  await saveSearch(page, 'mask');
  await expect.poll(() => [s.of[A].cart.length, s.of[A].stars.length, names(s, A).length]).toEqual([1, 1, 1]);
  s.me = null;
  await open(page, s);
}

test('stars and searches saved after a session ended are there when the same person signs back in', async ({ page, context }) => {
  const s = await accounts(context);
  await ended(page, s);
  await star(page, 2);
  await add(page, 2);
  await saveSearch(page, 'shirt');
  s.me = A;
  await open(page, s);
  await expect.poll(() => [s.of[A].cart.length, s.of[A].stars.length, names(s, A).length]).toEqual([2, 2, 2]);
  await expect.poll(async () => (await kept(page, 'sb_watchlist')).length).toBe(2);
  await expect.poll(async () => (await kept(page, 'sb_saved_searches')).length).toBe(2);
});

test('a guest after an ended session keeps their own things, and none of the other person’s', async ({ page, context }) => {
  const s = await accounts(context);
  // B has used this browser before.
  s.me = B;
  await open(page, s);
  await expect.poll(() => page.evaluate((b) => localStorage.getItem(`sb_cart_synced:${b}`), B)).toBe('1');
  s.me = null;
  await open(page, s);
  await ended(page, s);
  await add(page, 2);
  await star(page, 2);
  await saveSearch(page, 'shirt');
  const cart = await kept(page, 'sb_cart'), stars = await kept(page, 'sb_watchlist');
  s.me = B;
  await open(page, s);
  await expect.poll(() => s.of[B].cart).toEqual([cart[1].id]);
  await expect.poll(() => s.of[B].stars).toEqual([stars[1]]);
  await expect.poll(() => names(s, B).join()).toContain('shirt');
  expect(names(s, B)).toHaveLength(1);
  await expect.poll(async () => (await kept(page, 'sb_cart')).map(x => x.id)).toEqual([cart[1].id]);
  expect(s.of[A].cart).toHaveLength(1);
});

test('signed out in one tab, the other tab lets go of the searches too', async ({ page, context }) => {
  const s = await accounts(context);
  s.me = A;
  await open(page, s);
  await saveSearch(page, 'mask');
  const other = await context.newPage();
  await open(other, s);
  await expect.poll(() => names(s, A).length).toBe(1);
  await page.bringToFront();
  await page.locator('.user-chip').first().click();
  await page.getByText(/^(Log ?out|Sign out)$/i).last().click();
  await expect(page.locator('.steam-btn').first()).toBeVisible();
  await other.bringToFront();
  await expect(other.locator('.steam-btn').first()).toBeVisible();
  await saveSearch(other, 'scarf');
  const left = await kept(other, 'sb_saved_searches');
  expect(left).toHaveLength(1);
  expect(await kept(other, 'sb_recent_searches')).toEqual(['scarf']);
  s.me = B;
  await open(other, s);
  await expect.poll(() => names(s, B)).toEqual([left[0].name]);
});

test('Sign out everywhere leaves no cart, stars or searches behind', async ({ page, context }) => {
  const s = await accounts(context);
  s.me = A;
  await open(page, s);
  await add(page, 0);
  await star(page, 0);
  await saveSearch(page, 'mask');
  await page.goto('/profile/personal');
  await page.getByRole('button', { name: 'Sign out everywhere' }).click();
  await answer(page, 'Sign out everywhere');
  await expect(page.locator('.steam-btn').first()).toBeVisible();
  await expect(page).not.toHaveURL(/profile/);
  for (const k of ['sb_cart', 'sb_watchlist', 'sb_saved_searches', 'sb_recent_searches']) expect(await kept(page, k), k).toEqual([]);
});

test('notification mutes stay with the account that set them', async ({ page, context }) => {
  const s = await accounts(context);
  s.me = A;
  await open(page, s);
  await page.evaluate(() => localStorage.setItem('sb_mute_kinds', '["WALLET"]'));
  s.me = B;
  await open(page, s);
  await expect.poll(() => kept(page, 'sb_mute_kinds')).toEqual([]);
  s.me = A;
  await open(page, s);
  await expect.poll(() => kept(page, 'sb_mute_kinds')).toEqual(['WALLET']);
});
