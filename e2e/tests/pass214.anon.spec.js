// @ts-check
const { test, expect } = require('@playwright/test');
const { confirmAll } = require('./ask');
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
  await confirmAll(page);
  await page.addInitScript(() => {
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}

// Defect pass 214: failed saves on Profile > Personal, Support, Developers and
// Notifications said only the server's generic text, and a Personal tab
// reopened while an email or Anonymous shop save was out kept the old setting.
// Every request is stubbed, so no server data changes.

const later = (ms) => new Promise((ok) => setTimeout(ok, ms));
const boom = () => json({ code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' }, 500);
// In-app navigation, as a link does.
const go = (page, path) => page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate', { state: {} })); }, path);
const toasts = (page) => page.locator('.sale-toast');

async function personal(page, prefs, write) {
  await signedIn(page);
  await page.route('**/api/profile/me', (r) => r.fulfill(json({ user: { id: 3, displayName: 'carol', emailNotificationsEnabled: prefs.emails, anonymousShop: prefs.anon } })));
  await page.route('**/api/profile/email-mutes', (r) => (r.request().method() === 'GET'
    ? r.fulfill(json({ available: ['TRADES', 'AUCTIONS'], muted: [] })) : write(r)));
  await page.route('**/api/profile/email-notifications', write);
  await page.route('**/api/profile/anonymous-shop', write);
}

test.describe('pass214 · Profile > Personal settings (stubbed)', () => {
  test('a failed email, Anonymous shop or email category save says which one did not change', async ({ page }) => {
    await personal(page, { emails: true, anon: false }, (r) => r.fulfill(boom()));
    await page.goto('/profile/personal');
    const emails = page.getByRole('switch', { name: 'Email notifications' });
    await emails.click();
    await expect(toasts(page).filter({ hasText: /Could not turn off email notifications\. Something went wrong/ })).toHaveCount(1);
    await expect(emails).toHaveAttribute('aria-checked', 'true');
    const anon = page.getByRole('switch', { name: 'Anonymous shop' });
    await anon.click();
    await expect(toasts(page).filter({ hasText: /Could not turn on Anonymous shop\. Something went wrong/ })).toHaveCount(1);
    await expect(anon).toHaveAttribute('aria-checked', 'false');
    const trades = page.getByRole('checkbox', { name: 'Trade activity' });
    await trades.click();
    await expect(toasts(page).filter({ hasText: /Could not mute Trade activity emails\. Something went wrong/ })).toHaveCount(1);
    await expect(trades).toBeChecked();
  });

  test('left and reopened mid-save: the switches show what was saved', async ({ page }) => {
    const prefs = { emails: true, anon: false };
    await personal(page, prefs, async (r) => {
      const { enabled } = r.request().postDataJSON();
      await later(2000);
      if (r.request().url().includes('email-notifications')) prefs.emails = enabled; else prefs.anon = enabled;
      return r.fulfill(json({ ok: true }));
    });
    await page.goto('/profile/personal');
    await page.getByRole('switch', { name: 'Email notifications' }).click();
    await page.getByRole('switch', { name: 'Anonymous shop' }).click();
    await go(page, '/market');
    await page.waitForTimeout(100);
    await page.goBack();
    await expect(toasts(page).filter({ hasText: /Anonymous shop on/ })).toHaveCount(1, { timeout: 8000 });
    await page.waitForTimeout(500);
    await expect(page.getByRole('switch', { name: 'Email notifications' })).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByRole('switch', { name: 'Anonymous shop' })).toHaveAttribute('aria-checked', 'true');
    // Emails are off, so the per-category boxes are not offered.
    await expect(page.getByRole('checkbox', { name: 'Trade activity' })).toHaveCount(0);
  });
});

test.describe('pass214 · failed Support, Developers and Notifications writes name what failed (stubbed)', () => {
  test('Support: a failed reply and Mark Resolved name the ticket', async ({ page }) => {
    const ticket = { id: 41, subject: 'Item not showing', category: 'OTHER', status: 'OPEN', createdAt: Date.now(), updatedAt: Date.now() };
    await signedIn(page);
    await page.route('**/api/support/tickets', (r) => r.fulfill(json([ticket])));
    await page.route('**/api/support/tickets/41', (r) => r.fulfill(json({ ticket, messages: [{ id: 1, body: 'Hello', staff: false, createdAt: Date.now() }] })));
    await page.route('**/api/support/tickets/41/*', (r) => r.fulfill(boom()));
    await page.goto('/profile/support?ticket=41');
    const box = page.getByRole('textbox', { name: 'Reply to support' });
    await box.fill('Any news?');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(toasts(page).filter({ hasText: /Could not send your reply on ticket #41\. Something went wrong/ })).toHaveCount(1);
    await expect(box).toHaveValue('Any news?');
    await page.getByRole('button', { name: 'Mark Resolved' }).click();
    await expect(toasts(page).filter({ hasText: /Could not mark ticket #41 resolved\. Something went wrong/ })).toHaveCount(1);
  });

  test('Developers: a failed revoke or new key names the key', async ({ page }) => {
    await signedIn(page);
    await page.route('**/api/api-keys**', (r) => (r.request().method() === 'GET'
      ? r.fulfill(json([{ id: 5, label: 'price-bot', publicPrefix: 'sbk_ab12', scope: 'RO', createdAt: Date.now() }]))
      : r.fulfill(boom())));
    await page.goto('/profile/developers');
    await page.getByRole('button', { name: 'Revoke API key price-bot' }).click();
    await expect(toasts(page).filter({ hasText: /Could not revoke the API key "price-bot"\. Something went wrong/ })).toHaveCount(1);
    await page.getByRole('textbox', { name: 'API key label' }).fill('scraper');
    await page.getByRole('button', { name: '+ New Key' }).click();
    await expect(toasts(page).filter({ hasText: /Could not create the API key "scraper"\. Something went wrong/ })).toHaveCount(1);
  });

  test('Notifications: a failed Mark visible read or Clear read says what did not happen', async ({ page }) => {
    const row = (id, read) => ({ id, kind: 'NEW_LISTING_FROM_SELLER', title: `New listing ${id}`, body: 'Wizard Hat', read, createdAt: Date.now() - id * 1000 });
    await signedIn(page);
    await page.route('**/api/notifications**', (r) => {
      const p = new URL(r.request().url()).pathname;
      if (r.request().method() !== 'GET') return r.fulfill(boom());
      return r.fulfill(p.endsWith('unread-count') ? json({ unread: 2 }) : json({ items: [row(1, false), row(2, false), row(3, true)], unread: 2 }));
    });
    await page.goto('/notifications');
    // The filter toggle, not an unread row: each row's name also starts "Unread.",
    // so once the list had drawn the bare pattern matched three buttons.
    const readStatus = page.getByRole('group', { name: 'Read status' });
    await readStatus.getByRole('button', { name: /^Unread/ }).click();
    await page.getByRole('button', { name: 'Mark visible read (2)' }).click();
    await expect(toasts(page).filter({ hasText: /Could not mark 2 notifications read\. Something went wrong/ })).toHaveCount(1);
    await readStatus.getByRole('button', { name: /^All/ }).click();
    await page.getByRole('button', { name: 'Clear read', exact: true }).click();
    await expect(toasts(page).filter({ hasText: /Could not delete your read notifications\. Something went wrong/ })).toHaveCount(1);
  });
});
