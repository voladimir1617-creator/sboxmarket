// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 244 (d): email verification and email-change screens: a code
// pasted with invisible characters, error focus on Verify and Save, a Resend
// cooldown marking the code box invalid, and the reminder banner's Resend
// after the address was verified in another tab.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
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
    if (req.method() !== 'GET') return r.fulfill(await write(u.pathname, req));
    const body = await read(u.pathname, req, r);
    return body ? r.fulfill(body) : r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
const ADDR = 'pass244d@example.com';
const CODE = '0123456789abcdef0123456789abcdef';
// The signed-in user's real profile, with an email on file (verified or not).
const withEmail = (state) => async (p, req, r) => {
  if (p !== '/api/profile/me' && p !== '/api/auth/steam/me') return null;
  let body;
  try { body = JSON.parse(await (await r.fetch()).text()); } catch (_) { return null; }
  const user = p === '/api/profile/me' ? body.user : body;
  if (user) { user.email = ADDR; user.emailVerified = state.verified; }
  return json(body);
};
const badCode = () => json({ code: 'INVALID_TOKEN', message: 'Verification token does not match' }, 400);

test.describe('pass244d · email verification and email change (real jar, writes stubbed)', () => {
  test('a code pasted with a zero-width space verifies the address', async ({ page }) => {
    const state = { verified: false };
    const sent = [];
    await useJar(page, {
      read: withEmail(state),
      write: (p, req) => {
        if (p !== '/api/profile/email/verify') return json({ ok: true });
        const token = (req.postDataJSON() || {}).token;
        sent.push(token);
        // The server compares the code exactly (Java trim keeps U+200B).
        if (token !== CODE) return badCode();
        state.verified = true;
        return json({ email: ADDR, verified: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    await page.getByRole('textbox', { name: 'Email verification code' }).fill(CODE + '​', { timeout: 20_000 });
    await page.getByRole('button', { name: 'Verify', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: /^Email verified$/ })).toBeVisible();
    await expect(page.getByRole('alert').filter({ hasText: /does not match/ })).toHaveCount(0);
    expect(sent).toEqual([CODE]);
  });

  test('a code the server rejects puts focus back in the code box', async ({ page }) => {
    await useJar(page, {
      read: withEmail({ verified: false }),
      write: (p) => (p === '/api/profile/email/verify' ? badCode() : json({ ok: true })),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    const code = page.getByRole('textbox', { name: 'Email verification code' });
    await code.fill('deadbeef', { timeout: 20_000 });
    await page.getByRole('button', { name: 'Verify', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: /does not match/ })).toBeVisible();
    await expect(code).toBeFocused();
  });

  test('a Resend cooldown does not mark the empty code box invalid', async ({ page }) => {
    await useJar(page, {
      read: withEmail({ verified: false }),
      write: (p) => (p === '/api/profile/email/resend'
        ? json({ code: 'RESEND_COOLDOWN', message: 'Verification email already sent — wait 59s before requesting another.' }, 400)
        : json({ ok: true })),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    await page.getByRole('button', { name: '↻ Resend verification email' }).click({ timeout: 20_000 });
    await expect(page.getByRole('alert').filter({ hasText: /wait 59s/ })).toBeVisible();
    const code = page.getByRole('textbox', { name: 'Email verification code' });
    await expect(code).not.toHaveAttribute('aria-invalid', 'true');
    await expect(code).not.toHaveAttribute('aria-describedby', /.+/);
  });

  test('an address the server rejects puts focus back in the email box', async ({ page }) => {
    await useJar(page, {
      read: withEmail({ verified: false }),
      write: (p) => (p === '/api/profile/email'
        ? json({ code: 'EMAIL_TAKEN', message: 'That email is already linked to another SkinBox account. Use a different address or contact support if this is yours.' }, 400)
        : json({ ok: true })),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    await page.getByRole('button', { name: 'Edit email address' }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Email address' });
    await box.fill('taken@example.com');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: /already linked/ })).toBeVisible();
    await expect(box).toBeFocused();
  });

  test('the reminder banner\'s Resend after the address was verified elsewhere says so and goes away', async ({ page }) => {
    const state = { verified: false };
    await useJar(page, {
      read: withEmail(state),
      write: (p) => {
        if (p !== '/api/profile/email/resend') return json({ ok: true });
        state.verified = true;
        return json({ email: ADDR, verified: true, resent: false });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/market`);
    await expect(page.getByText(/is not confirmed yet/)).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Resend email', exact: true }).click();
    await expect(page.getByText('Your email is already verified.').first()).toBeVisible();
    await expect(page.getByText(/is not confirmed yet/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Sent', exact: true })).toHaveCount(0);
  });
});
