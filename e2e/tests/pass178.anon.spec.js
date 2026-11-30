// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 178.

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

// Pass 178: Save gates that miss the server's whitespace collapse, the bell
// list in a short window, the market main landmark name, and the stall
// load-error Retry double-press.

const base = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Real-jar tests: every write is answered here, never by the server.
async function noWrites(page, seen = []) {
  await page.route('**/api/**', (r) => {
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(r.request().method())) { seen.push(r.request().url()); return r.fulfill(json({})); }
    return r.fallback();
  });
  return seen;
}
const consent = (page) => page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });

test.describe('pass 178 Save gates match the server whitespace collapse', () => {
  test('loadout rename with only a doubled space is unchanged and sends nothing', async ({ page }) => {
    const seen = await noWrites(page);
    await page.request.get(`${base}/api/auth/steam/dev-login?userId=2&next=/`);
    // Make the seeded loadout user 2's own (GET only; nothing is written).
    await page.route(/\/api\/loadouts\/1(\?|$)/, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = await res.json();
      if (body.loadout) body.loadout.ownerUserId = 2; else body.ownerUserId = 2;
      return r.fulfill(json(body));
    });
    await page.goto(`${base}/loadout/1`);
    await page.getByRole('button', { name: /Rename/ }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await expect(box).toHaveValue('Cardboard Connoisseur');
    // The server stores "Cardboard Connoisseur" for this (runs of spaces collapse).
    await box.fill('Cardboard  Connoisseur ');
    await expect(page.getByRole('button', { name: /^Save$/ })).toBeDisabled();
    await box.press('Enter');
    await expect(box).toBeHidden();
    expect(seen.filter((u) => /\/api\/loadouts\//.test(u))).toHaveLength(0);
  });

  test('stall bio with doubled spaces and padded lines is unchanged and does not re-save', async ({ page }) => {
    const seen = await noWrites(page);
    await page.request.get(`${base}/api/auth/steam/dev-login?userId=2&next=/`);
    await page.route('**/api/listings/stall/2', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      const body = await res.json();
      body.seller.stallBio = 'Fast trades, usually same day.\n\nDM me for bundles.';
      return r.fulfill(json(body));
    });
    await page.goto(`${base}/stall/2`);
    await page.getByRole('button', { name: /Edit/ }).filter({ hasText: /✎ Edit/ }).first().click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Stall bio' });
    await expect(box).toHaveValue('Fast trades, usually same day.\n\nDM me for bundles.');
    await box.fill('Fast trades,  usually same day.  \n\n\n  DM me for  bundles.');
    const save = page.getByRole('button', { name: /^Save$/ });
    await expect(save).toHaveAttribute('aria-disabled', 'true');
    await save.click({ force: true });
    await box.press('Control+Enter');
    await expect(box).toBeVisible();
    expect(seen.filter((u) => /stall-bio/.test(u))).toHaveLength(0);
  });
});

test.describe('pass 178 notification bell list in a short window', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({
    id: 9000 + i, kind: 'OFFER_RECEIVED', title: 'Offer number ' + i,
    body: 'Someone offered on your listing number ' + i, read: false, createdAt: Date.now() - i * 60000
  }));
  for (const vp of [{ width: 640, height: 450 }, { width: 1500, height: 500 }]) {
    test(`the bell list ends above the screen bottom and the tab bar at ${vp.width}x${vp.height}`, async ({ page }) => {
      await page.setViewportSize(vp);
      await consent(page);
      await noWrites(page);
      await page.route(/\/api\/notifications(\?|$)/, (r) => (r.request().method() === 'GET' ? r.fulfill(json({ items, unread: 12 })) : r.fallback()));
      await page.route('**/api/notifications/unread-count', (r) => r.fulfill(json({ count: 12 })));
      await page.request.get(`${base}/api/auth/steam/dev-login?userId=2&next=/`);
      await page.goto(`${base}/market`);
      await page.getByRole('button', { name: /^Notifications/ }).first().click({ timeout: 20_000 });
      const menu = page.getByRole('menu', { name: 'Notifications' });
      const viewAll = menu.getByRole('menuitem').last();
      await expect(viewAll).toBeAttached();
      const limit = await page.evaluate(() => {
        const bar = document.querySelector('.csfloat-mobile-nav');
        const r = bar && bar.getBoundingClientRect();
        return r && r.height > 0 ? Math.min(window.innerHeight, r.top) : window.innerHeight;
      });
      const mb = await menu.boundingBox();
      expect(mb.y + mb.height).toBeLessThanOrEqual(limit);
      // The list scrolls inside the panel; its last row (View all) is reachable on screen.
      await menu.evaluate((el) => { el.style.scrollBehavior = 'auto'; el.scrollTop = el.scrollHeight; });
      const vb = await viewAll.boundingBox();
      expect(vb.y + vb.height).toBeLessThanOrEqual(limit + 1);
    });
  }
});

test.describe('pass 178 market main landmark', () => {
  test('the market main region is named by its heading like the other pages', async ({ page }) => {
    await consent(page);
    await noWrites(page);
    await page.goto(`${base}/market`);
    await expect(page.getByRole('main', { name: 'Marketplace' })).toBeVisible({ timeout: 20_000 });
  });
});

test.describe('pass 178 stall load-error Retry', () => {
  test('a double-click on Retry asks once while the panel waits, and a later press asks again', async ({ page }) => {
    await consent(page);
    await noWrites(page);
    // 'fail': answer 500 at once; 'hold': wait for the test, then 500; 'ok': the real stall.
    let mode = 'fail', calls = 0, release;
    const gate = new Promise((ok) => { release = ok; });
    await page.route('**/api/listings/stall/2', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      calls++;
      if (mode === 'ok') return r.fallback();
      if (mode === 'hold') await gate;
      return r.fulfill(json({ error: 'boom' }, 500));
    });
    await page.goto(`${base}/stall/2`);
    await expect(page.getByRole('heading', { name: /Couldn.t load this stall/ })).toBeVisible({ timeout: 20_000 });
    const retry = page.getByRole('alert').getByRole('button', { name: 'Retry' });
    mode = 'hold';
    const before = calls;
    await retry.dblclick();
    await expect.poll(() => calls).toBeGreaterThan(before);
    await expect(retry).toHaveAttribute('aria-disabled', 'true');
    await expect(retry).toBeFocused();
    // The second click of the pair was made while the first was out: no second request.
    expect(calls).toBe(before + 1);
    release();
    // The answer (still failing) frees Retry; a press after it asks again.
    await expect(retry).not.toHaveAttribute('aria-disabled', 'true');
    await expect(retry).toBeFocused();
    mode = 'ok';
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: /AtlasTrades/ })).toBeVisible();
    expect(calls).toBe(before + 2);
  });
});
