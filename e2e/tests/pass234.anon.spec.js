// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 234: Profile > Personal Info email row: invisible characters in
// the address, Resend after the address was verified elsewhere, Resend wording.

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
const ADDR = 'pass234@example.com';
// The signed-in user's real profile, with an email on file (verified or not).
const withEmail = (state) => async (p, req, r) => {
  if (p !== '/api/profile/me' && p !== '/api/auth/steam/me') return null;
  let body;
  try { body = JSON.parse(await (await r.fetch()).text()); } catch (_) { return null; }
  const user = p === '/api/profile/me' ? body.user : body;
  if (user) { user.email = ADDR; user.emailVerified = state.verified; }
  return json(body);
};
// The server's own address rule: invisible characters make it invalid.
const SERVER_EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,24}$/;

test.describe('pass234 · Personal Info email row (real jar, writes stubbed)', () => {
  test('an address pasted with a leading zero-width space is saved without it', async ({ page }) => {
    const sent = [];
    await useJar(page, {
      write: (p, req) => {
        if (p !== '/api/profile/email') return json({ ok: true });
        const email = (req.postDataJSON() || {}).email;
        sent.push(email);
        return SERVER_EMAIL_RE.test(email)
          ? json({ email, verified: false })
          : json({ code: 'INVALID_EMAIL', message: 'Please enter a valid email address' }, 400);
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    await page.getByRole('button', { name: 'Edit email address' }).click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'Email address' }).fill('\u200B' + ADDR);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: /Verification email sent to pass234@example\.com/ })).toBeVisible();
    await expect(page.getByRole('alert').filter({ hasText: /valid email/ })).toHaveCount(0);
    expect(sent).toEqual([ADDR]);
  });

  test('Resend after the address was verified in another tab says it is verified, not "sent"', async ({ page }) => {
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
    await page.goto(`${JAR}/profile/personal`);
    await page.getByRole('button', { name: '↻ Resend verification email' }).click({ timeout: 20_000 });
    await expect(page.getByRole('status').filter({ hasText: /^Email verified$/ })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: /email sent/i })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '↻ Resend verification email' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Edit email address' })).toBeFocused();
  });

  test('Resend names the address and says the earlier code stopped working', async ({ page }) => {
    await useJar(page, {
      read: withEmail({ verified: false }),
      write: (p) => (p === '/api/profile/email/resend'
        ? json({ email: ADDR, verified: false, resent: true }) : json({ ok: true })),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/profile/personal`);
    await page.getByRole('button', { name: '↻ Resend verification email' }).click({ timeout: 20_000 });
    await expect(page.getByRole('status').filter({ hasText: /sent to pass234@example\.com/ }))
      .toContainText(/earlier emails no longer work/);
  });
});
