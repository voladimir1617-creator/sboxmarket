// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 200.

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


// Defect pass 200: late answers on the Support page and in the Loadout Lab.
// A new ticket (or loadout) that answered after the user pressed Cancel and
// started another one closed the reopened form and threw the new draft away
// (the Loadout Lab also jumped to the first loadout). A ticket row clicked
// just before + New Ticket opened its thread over the form being typed.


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
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));

test.describe('pass200 · Support page late answers (real jar)', () => {
  test('a ticket that answers after Cancel leaves the new ticket being typed', async ({ page }) => {
    await useJar(page);
    await signIn(page, 2);
    let answered = false;
    // The create is stubbed (no ticket is filed) and answers late.
    await page.route(`${JAR}/api/support/tickets`, async (r) => {
      if (r.request().method() !== 'POST') return r.fallback();
      await later(1500);
      answered = true;
      return r.fulfill(json({ id: 4242, subject: 'First question', category: 'OTHER', status: 'OPEN' }));
    });
    await page.goto(`${JAR}/support`);
    await page.getByRole('button', { name: /^\+ New Ticket$/ }).first().click();
    const subject = page.getByRole('textbox', { name: 'Ticket subject' });
    const body = page.getByRole('textbox', { name: 'Ticket message body' });
    await subject.fill('First question');
    await body.fill('The first message.');
    await page.getByRole('button', { name: /^Submit Ticket$/ }).click();
    await page.getByRole('button', { name: /^Cancel$/ }).click();
    await page.getByRole('button', { name: /^\+ New Ticket$/ }).first().click();
    await subject.fill('Second question');
    await expect.poll(() => answered).toBe(true);
    await expect(page.getByText(/Ticket #4242 opened/)).toBeVisible();
    await expect(subject).toHaveValue('Second question');
    await expect(page.getByRole('button', { name: /^Cancel$/ })).toBeVisible();
  });

  test('a ticket clicked just before + New Ticket does not open over the form', async ({ page }) => {
    await useJar(page);
    await signIn(page, 2);
    const T = { id: 77, subject: 'Old trade question', category: 'TRADE', status: 'WAITING_STAFF', updatedAt: Date.now() - 60000 };
    let answered = false;
    await page.route(`${JAR}/api/support/tickets`, (r) => (r.request().method() === 'GET' ? r.fulfill(json([T])) : r.fallback()));
    await page.route(`${JAR}/api/support/tickets/77`, async (r) => {
      await later(1500);
      answered = true;
      return r.fulfill(json({ ticket: T, messages: [] }));
    });
    await page.goto(`${JAR}/support`);
    await page.getByRole('button', { name: /^Open ticket #77/ }).click();
    await page.getByRole('button', { name: /^\+ New Ticket$/ }).click();
    const subject = page.getByRole('textbox', { name: 'Ticket subject' });
    await subject.fill('Fresh issue');
    await expect.poll(() => answered).toBe(true);
    await page.waitForTimeout(300);
    await expect(page.getByRole('heading', { name: /#77 · Old trade question/ })).toHaveCount(0);
    await expect(subject).toHaveValue('Fresh issue');
  });
});

test.describe('pass200 · Loadout Lab late create (real jar)', () => {
  test('a loadout that answers after Cancel keeps the new name and does not open', async ({ page }) => {
    await useJar(page);
    await signIn(page, 2);
    let answered = false;
    await page.route(`${JAR}/api/loadouts`, async (r) => {
      if (r.request().method() !== 'POST') return r.fallback();
      await later(1500);
      answered = true;
      return r.fulfill(json({ id: 1, name: 'First kit', visibility: 'PUBLIC' }));
    });
    await page.goto(`${JAR}/loadout?view=mine`);
    await page.getByRole('button', { name: /^\+ Create$/ }).click();
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await box.fill('First kit');
    await box.press('Enter');
    await page.getByRole('button', { name: /^Cancel$/ }).click();
    await page.getByRole('button', { name: /^\+ Create$/ }).click();
    await box.fill('Second kit');
    await expect.poll(() => answered).toBe(true);
    await expect(page.getByText(/Created loadout "First kit"/)).toBeVisible();
    await expect(page).toHaveURL(/\/loadout\?view=mine$/);
    await expect(box).toHaveValue('Second kit');
  });
});
