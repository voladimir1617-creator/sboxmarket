// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 223b: the stall's item search and its bio.
// - A stall search of a pasted name with a trailing zero-width space (or of
//   one alone) emptied the grid: "No listings match" over a stall that has it.
// - A bio link typed before an ellipsis or a closing curly quote took that
//   character into the link, so it opened a page that does not exist.
// - Editing a bio only by a pasted zero-width character kept Save live and
//   toasted "Bio updated." though the server saves the same bio.

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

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
// The real stall 2 (AtlasTrades), with the bio given.
const withBio = (bio) => async (p, req, r) => {
  if (p !== '/api/listings/stall/2') return null;
  const res = await r.fetch();
  const j = await res.json();
  j.seller.stallBio = bio;
  return json(j);
};

test.describe('pass223b · stall search and bio (real jar, writes stubbed)', () => {
  test('stall search: a pasted name with a zero-width space finds its listing, one alone filters nothing', async ({ page }) => {
    await useJar(page);
    await page.goto(`${JAR}/stall/2`);
    // Real cards, not the grey ones shown while the stall loads.
    const cards = page.locator('.listing-grid > :not(.skeleton-card)');
    await expect(cards.first()).toBeVisible({ timeout: 20_000 });
    const all = await cards.count();
    const box = page.getByRole('searchbox', { name: 'Filter stall by item name or category' });
    await box.fill('\u200b');
    await expect(page.getByText(/No listings match/)).toHaveCount(0);
    await expect(cards).toHaveCount(all);
    await box.fill('Police Hat\u200b');
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText('Police Hat');
  });

  test('stall bio: an ellipsis or closing curly quote after a link is not part of it', async ({ page }) => {
    await useJar(page, { read: withBio('Discord https://discord.gg/atlas\u2026 or \u201Chttps://steamcommunity.com/groups/atlas\u201D.') });
    await page.goto(`${JAR}/stall/2`);
    const links = page.locator('a[rel~="ugc"]');
    await expect(links.first()).toBeVisible({ timeout: 20_000 });
    await expect(links).toHaveCount(2);
    await expect(links.nth(0)).toHaveAttribute('href', 'https://discord.gg/atlas');
    await expect(links.nth(1)).toHaveAttribute('href', 'https://steamcommunity.com/groups/atlas');
  });

  test('stall bio editor: a zero-width character alone changes nothing, so Save sends nothing', async ({ page }) => {
    let puts = 0;
    await useJar(page, {
      read: withBio('Fast trades, usually within the hour.'),
      write: (p) => { if (p === '/api/profile/stall-bio') puts++; return json({ stallBio: 'Fast trades, usually within the hour.' }); },
    });
    await signIn(page, 2);
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: /Edit/ }).and(page.locator('[title="Edit your stall bio"]')).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'Stall bio' });
    await box.press('End');
    await box.pressSequentially('\u200b');
    await expect(box).toHaveValue('Fast trades, usually within the hour.\u200b');
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await expect(save).toHaveAttribute('aria-disabled', 'true');
    // aria-disabled, so Playwright would wait for it to be enabled; press it anyway.
    await save.click({ force: true });
    await box.press('Control+Enter');
    await page.waitForTimeout(500);
    expect(puts).toBe(0);
    await expect(page.locator('.sale-toast')).toHaveCount(0);
  });
});
