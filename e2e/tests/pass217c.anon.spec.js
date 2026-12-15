// @ts-check
const { test, expect } = require('@playwright/test');
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
// Local runs serve the static copy under test from STATIC; in CI the server serves its own.
const STATIC = process.env.STATIC || '';
async function signedIn(page) {
  if (STATIC) {
    await page.route((u) => !u.pathname.startsWith('/api/') && /^(localhost|127\.0\.0\.1)$/.test(u.hostname), async (r) => {
      const u = new URL(r.request().url());
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    });
  }
  await page.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}

// Defect pass 217c: a support reply typed while the last one was sending was
// wiped, a reply of only invisible characters was sent and refused, and the
// Developers key list read that answered last put back the list from before
// a new key. Every request is stubbed, so no server data changes.

const later = (ms) => new Promise((ok) => setTimeout(ok, ms));
const toasts = (page) => page.locator('.sale-toast');
const ticket = { id: 41, subject: 'Item not showing', category: 'OTHER', status: 'OPEN', createdAt: Date.now(), updatedAt: Date.now() };
async function thread(page, reply) {
  await signedIn(page);
  await page.route('**/api/support/tickets', (r) => r.fulfill(json([ticket])));
  await page.route('**/api/support/tickets/41', (r) => r.fulfill(json({ ticket, messages: [{ id: 1, body: 'Hello', author: 'USER', authorName: 'carol', createdAt: Date.now() }] })));
  await page.route('**/api/support/tickets/41/reply', reply);
  await page.goto('/profile/support?ticket=41');
  return page.getByRole('textbox', { name: 'Reply to support' });
}

test.describe('pass217c · Support thread and Developers keys (stubbed)', () => {
  test('Support: text typed while a reply sends stays in the box', async ({ page }) => {
    const box = await thread(page, async (r) => { await later(1500); return r.fulfill(json({ id: 2 })); });
    await box.fill('It still does not show');
    await box.press('Enter');
    await page.waitForTimeout(200);
    // The next thought, typed before the first reply has landed.
    await box.fill('The trade ID is 77');
    await expect(toasts(page).filter({ hasText: /Reply sent on ticket #41/ })).toHaveCount(1);
    await page.waitForTimeout(400);
    await expect(box).toHaveValue('The trade ID is 77');
  });

  test('Support: a reply of only invisible characters is not sent', async ({ page }) => {
    let sent = 0;
    const box = await thread(page, (r) => { sent++; return r.fulfill(json({ code: 'INVALID_BODY', message: 'Message body is required' }, 400)); });
    await box.fill('​');
    const send = page.getByRole('button', { name: 'Send', exact: true });
    await expect(send).toHaveAttribute('aria-disabled', 'true');
    await box.press('Enter');
    await send.click({ force: true });
    await page.waitForTimeout(400);
    expect(sent).toBe(0);
    await expect(toasts(page).filter({ hasText: /Could not send/ })).toHaveCount(0);
  });

  test('Developers: a slow first list read does not hide a key minted meanwhile', async ({ page }) => {
    await signedIn(page);
    const old = [{ id: 5, label: 'price-bot', publicPrefix: 'sbk_ab12', scope: 'RO', createdAt: Date.now() }];
    const now = [{ id: 6, label: 'scraper', publicPrefix: 'sbk_cd34', scope: 'RW', createdAt: Date.now() }, ...old];
    let reads = 0;
    await page.route('**/api/api-keys', async (r) => {
      if (r.request().method() === 'POST') return r.fulfill(json({ id: 6, label: 'scraper', token: 'sbk_cd34_secret', createdAt: Date.now() }));
      if (++reads === 1) { await later(2000); return r.fulfill(json(old)); }
      return r.fulfill(json(now));
    });
    await page.goto('/profile/developers');
    await page.getByRole('textbox', { name: 'API key label' }).fill('scraper');
    await page.getByRole('button', { name: '+ New Key' }).click();
    const revoke = page.getByRole('button', { name: 'Revoke API key scraper' });
    await expect(revoke).toBeVisible();
    // The first read, answering last, must not put the old list back.
    await page.waitForTimeout(2300);
    await expect(revoke).toBeVisible();
    await expect(page.getByRole('button', { name: 'Revoke API key price-bot' })).toBeVisible();
  });
});
