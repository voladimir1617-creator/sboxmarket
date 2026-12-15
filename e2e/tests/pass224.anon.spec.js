// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 224: the New Ticket form's blank-message prompt, and keyboard
// focus on a Help Center answer opened by a link or by Back.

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

test.describe('pass224 · New Ticket validation (real jar, writes stubbed)', () => {
  test('a ticket with a subject but no message asks only for the message', async ({ page }) => {
    const sent = [];
    await useJar(page, { write: (p) => { sent.push(p); return json({ ok: true }); } });
    await signIn(page, 3);
    await page.goto(`${JAR}/support`);
    await page.getByRole('button', { name: '+ New Ticket' }).first().click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'Ticket subject' }).fill('Where is my hat');
    const body = page.getByRole('textbox', { name: 'Ticket message body' });
    await page.getByRole('button', { name: 'Submit Ticket' }).click();
    await expect(body).toBeFocused();
    const toast = page.locator('.sale-toast').first();
    await expect(toast).toContainText('Add a message first.', { timeout: 3000 });
    await expect(toast).not.toContainText(/subject/i);
    expect(sent.filter((p) => p.startsWith('/api/support'))).toEqual([]);
  });
});

test.describe('pass224 · Help Center answer focus after a jump (real jar)', () => {
  test('/help?q=API opens the API answer with keyboard focus on its question', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help?q=API`);
    const q = page.getByRole('button', { name: /How do I use the API from a bot/ });
    await expect(q).toHaveAttribute('aria-expanded', 'true', { timeout: 20_000 });
    await expect(q).toBeFocused();
  });

  test('Back from Contact Support reopens the answer with focus on its question', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/help`);
    const q = page.getByRole('button', { name: 'Is there a system status page?' });
    await q.click({ timeout: 20_000 });
    await expect(q).toHaveAttribute('aria-expanded', 'true');
    await page.getByRole('link', { name: /Contact Support/ }).click();
    await expect(page).toHaveURL(/\/support$/);
    await page.goBack();
    const back = page.getByRole('button', { name: 'Is there a system status page?' });
    await expect(back).toHaveAttribute('aria-expanded', 'true', { timeout: 10_000 });
    await expect(back).toBeFocused();
    await expect(back).toBeInViewport();
  });
});
