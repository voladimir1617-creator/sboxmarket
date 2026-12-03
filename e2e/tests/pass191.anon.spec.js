// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 191.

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


// Pass 191: the Personal Info email box and verification-code box drop
// their error (aria-invalid, the red line) once the user edits the field
// it was about; and the stall Contact "Message sent" toast names the
// seller, because the send can answer after another stall has opened.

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

test.describe('pass191 · Personal Info email errors (real jar)', () => {
  test('fixing the address clears the email box error', async ({ page }) => {
    await useJar(page);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
    await page.goto(`${JAR}/profile/personal`);
    await page.getByRole('button', { name: 'Edit email address' }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Email address' });
    await box.fill('not-an-email');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(box).toHaveAttribute('aria-invalid', 'true');
    await box.fill('carol@example.com');
    await expect(box).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText(/doesn.t look like a valid email address/)).toHaveCount(0);
  });

  test('typing a code clears the verification code box error', async ({ page }) => {
    await useJar(page);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
    await page.route(`${JAR}/api/profile/me`, async (r) => {
      try {
        const res = await r.fetch();
        const body = await res.json();
        body.user = { ...(body.user || {}), email: 'pass191@example.com', emailVerified: false };
        await r.fulfill({ response: res, json: body });
      } catch (_) { /* the test ended while a profile re-read was in flight */ }
    });
    await page.goto(`${JAR}/profile/personal`);
    const code = page.getByRole('textbox', { name: 'Email verification code' });
    await expect(code).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Verify', exact: true }).click();
    await expect(code).toHaveAttribute('aria-invalid', 'true');
    await code.fill('deadbeef');
    await expect(code).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText(/Paste the code from your verification email/)).toHaveCount(0);
  });
});

test.describe('pass191 · stall Contact toast (real jar)', () => {
  test('a message that answers after another stall opened names the seller it went to', async ({ page }) => {
    await useJar(page);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
    let release;
    const held = new Promise((ok) => { release = ok; });
    await page.route(`${JAR}/api/support/tickets`, async (r) => {
      if (r.request().method() !== 'POST') return r.fallback();
      await held;
      await r.fulfill(json({ id: 991 }));
    });
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: /Contact/ }).click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'Message to support about this seller' }).fill('Is the coat still available?');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.evaluate(() => { history.pushState({}, '', '/stall/4'); dispatchEvent(new PopStateEvent('popstate')); });
    await expect(page.getByRole('heading', { name: /GhostlyDeals/ }).first()).toBeVisible({ timeout: 20_000 });
    release();
    await expect(page.getByText(/Message to @AtlasTrades sent through support/).first()).toBeVisible();
  });
});
