// @ts-check
const { test, expect } = require('@playwright/test');
const { confirmAll } = require('./ask');

// Defect pass 240c: Profile > Developers (API keys) toasts.
// - A failed create named the label as typed: a label of only spaces read
//   `Could not create the API key "   "`, and a trailing zero-width space or
//   spaces stayed inside the quotes. It now names the label the server saves.
// - With two keys sharing a label ("Untitled"), the revoke toasts did not say
//   which one went, though the confirm did. They now add the key's prefix.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { read = () => null, write = () => json({ ok: true }) } = {}) {
  await confirmAll(page);
  await page.addInitScript(() => {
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
const toasts = (page) => page.locator('.sale-toast');
const LIMIT = json({ error: 'You already have 20 active API keys (cap: 20).', code: 'API_KEY_LIMIT' }, 400);
const now = Date.now();
const TWINS = [
  { id: 41, label: 'Untitled', publicPrefix: 'sbx_live_aaaa1111', scope: 'RW', createdAt: now, revoked: false },
  { id: 42, label: 'Untitled', publicPrefix: 'sbx_live_bbbb2222', scope: 'RO', createdAt: now - 1000, revoked: false },
];

async function openDevelopers(page, opts) {
  await useJar(page, opts);
  await signIn(page, 3);
  await page.goto(`${JAR}/profile/developers`);
  return page.getByRole('textbox', { name: 'API key label' });
}

test.describe('pass240c · API key toasts (real jar, writes stubbed)', () => {
  test('a failed create with a spaces-only label names "Untitled", not a blank', async ({ page }) => {
    const box = await openDevelopers(page, { write: (p) => (p === '/api/api-keys' ? LIMIT : json({ ok: true })) });
    await box.fill('   ', { timeout: 20_000 });
    await page.getByRole('button', { name: '+ New Key' }).click();
    await expect(toasts(page).filter({ hasText: /Could not create the API key "Untitled"\. You already have 20/ })).toHaveCount(1);
  });

  test('a failed create drops spaces and a zero-width space around the label', async ({ page }) => {
    const box = await openDevelopers(page, { write: (p) => (p === '/api/api-keys' ? LIMIT : json({ ok: true })) });
    await box.fill('  my-bot​ ', { timeout: 20_000 });
    await box.press('Enter');
    await expect(toasts(page).filter({ hasText: /Could not create the API key "my-bot"\. You already have 20/ })).toHaveCount(1);
  });

  test('revoking one of two "Untitled" keys says which one went', async ({ page }) => {
    let gone = false;
    await openDevelopers(page, {
      read: (p) => (p === '/api/api-keys' ? json(gone ? [{ ...TWINS[0], revoked: true }, TWINS[1]] : TWINS) : null),
      write: (p) => { if (p === '/api/api-keys/41') gone = true; return json({ id: 41, revoked: true }); },
    });
    await page.getByRole('button', { name: 'Revoke API key Untitled (sbx_live_aaaa1111)' }).click({ timeout: 20_000 });
    await expect(toasts(page).filter({ hasText: 'API key "Untitled" (sbx_live_aaaa1111…) revoked' })).toHaveCount(1);
  });

  test('a failed revoke of one of two "Untitled" keys says which one', async ({ page }) => {
    await openDevelopers(page, {
      read: (p) => (p === '/api/api-keys' ? json(TWINS) : null),
      write: () => json({ error: 'Something went wrong.' }, 500),
    });
    await page.getByRole('button', { name: 'Revoke API key Untitled (sbx_live_bbbb2222)' }).click({ timeout: 20_000 });
    await expect(toasts(page).filter({ hasText: /Could not revoke the API key "Untitled" \(sbx_live_bbbb2222…\)\. Something went wrong/ })).toHaveCount(1);
  });
});
