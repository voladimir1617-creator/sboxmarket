// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 246b: the support New Ticket form's draft and its failed-send toast.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page, { write = () => json({ ok: true }) } = {}) {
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
    return r.fallback();
  });
}
const signIn = (page, id) => page.request.get(`${JAR}/api/auth/steam/dev-login?userId=${id}&next=/`);
// Where the footer's Report a Bug link goes (the router's navigate()).
async function spaGo(page, path) {
  await page.evaluate((p) => { history.pushState({}, '', p); window.dispatchEvent(new PopStateEvent('popstate')); }, path);
}
async function typeTicket(page) {
  await page.goto(`${JAR}/support`);
  await page.getByRole('button', { name: '+ New Ticket' }).first().click({ timeout: 20_000 });
  await page.getByLabel('Ticket subject').fill('Knife never arrived');
  await page.getByLabel('Ticket category').selectOption('TRADE');
  await page.getByLabel('Ticket message body').fill('Trade 4411 shows delivered but nothing came.');
}
async function expectTyped(page) {
  await expect(page.getByLabel('Ticket subject')).toHaveValue('Knife never arrived');
  await expect(page.getByLabel('Ticket category')).toHaveValue('TRADE');
  await expect(page.getByLabel('Ticket message body')).toHaveValue('Trade 4411 shows delivered but nothing came.');
}

test.describe('pass246b · support New Ticket draft and failed send (real jar, writes stubbed)', () => {
  test('the Report a Bug link does not wipe a ticket being typed', async ({ page }) => {
    await useJar(page);
    await signIn(page, 3);
    await typeTicket(page);
    await spaGo(page, '/support?topic=bug');
    await expect(page.locator('.sale-toast').first()).toContainText('Your unsent ticket "Knife never arrived" is still in the form.');
    await expectTyped(page);
  });

  test('a typed ticket kept over a reload survives arriving by a topic link', async ({ page }) => {
    await useJar(page);
    await signIn(page, 3);
    await typeTicket(page);
    // A fresh load of a topic link restores the kept ticket; the link must not replace it.
    await page.goto(`${JAR}/support?topic=bug`);
    await expect(page.locator('.sale-toast').first()).toContainText('is still in the form', { timeout: 20_000 });
    await expectTyped(page);
    // The link's parameters are still cleaned from the address.
    await expect(page).toHaveURL(/\/support$/);
  });

  test('a failed send quotes the subject without invisible or reversing characters', async ({ page }) => {
    await useJar(page, {
      write: (p) => (p === '/api/support/tickets'
        ? json({ error: 'Support is down', code: 'UNAVAILABLE' }, 400)
        : json({ ok: true })),
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/support`);
    await page.getByRole('button', { name: '+ New Ticket' }).first().click({ timeout: 20_000 });
    await page.getByLabel('Ticket subject').fill('​  Trade ‮55   ');
    await page.getByLabel('Ticket message body').fill('Please look.');
    await page.getByRole('button', { name: 'Submit Ticket' }).click();
    const t = page.locator('.sale-toast').filter({ hasText: 'Could not open the ticket' }).first();
    await expect(t).toContainText('Could not open the ticket — "Trade 55". Support is down');
    expect(await t.innerText()).not.toMatch(/[​‮]/);
  });
});
