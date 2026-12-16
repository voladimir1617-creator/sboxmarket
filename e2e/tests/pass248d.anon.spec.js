// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 248 (D): Loadout Lab rename and delete of your own loadout.
// - Browser Back after Delete went to the deleted loadout's URL, which shows
//   "Loadout #N doesn't exist" over someone else's loadout.
// - Text typed into the rename box while a rename saved was thrown away.
// - Renaming or deleting a loadout already deleted in another tab said
//   "Not found" and left the gone loadout on screen.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';
const later = (ms) => new Promise((ok) => setTimeout(ok, ms));
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const GONE = json({ code: 'NOT_FOUND', message: 'Not found' }, 404);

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

// User 3's own loadout, served until `gone()` says it was deleted; then the
// jar answers for the id as for any missing loadout.
const LID = 904811;
function ownLoadout(gone = () => false, name = () => 'Night set') {
  const loadout = () => ({ id: LID, name: name(), ownerUserId: 3, ownerName: 'carol', visibility: 'PRIVATE', favorites: 0, totalValue: 0, filledSlots: 0 });
  return (p) => {
    if (gone()) return null;
    if (p === '/api/loadouts/mine') return json([loadout()]);
    if (p === `/api/loadouts/${LID}`) return json({ loadout: loadout(), slots: [], favorited: false });
    return null;
  };
}

test.describe('pass248d · Loadout Lab rename and delete (real jar, writes stubbed)', () => {
  test('Delete: browser Back goes to the list, not to the deleted loadout', async ({ page }) => {
    let deleted = false;
    await useJar(page, {
      read: ownLoadout(() => deleted),
      write: (p, req) => { if (req.method() === 'DELETE' && p === `/api/loadouts/${LID}`) deleted = true; return json({ ok: true }); },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout?view=mine`);
    await page.locator(`.loadout-card-name a[href="/loadout/${LID}"]`).click({ timeout: 20_000 });
    await expect(page).toHaveURL(new RegExp(`/loadout/${LID}$`));
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.locator('.sale-toast').first()).toContainText('Loadout "Night set" deleted.');
    await expect(page).not.toHaveURL(new RegExp(`/loadout/${LID}`));
    await page.goBack();
    await page.waitForTimeout(800);
    await expect(page).not.toHaveURL(new RegExp(`/loadout/${LID}`));
    await expect(page.getByText(`Loadout #${LID} doesn't exist`)).toHaveCount(0);
  });

  test('Rename: text typed while the rename saves stays in the box', async ({ page }) => {
    let name = 'Night set';
    await useJar(page, {
      read: ownLoadout(() => false, () => name),
      write: async (p, req) => {
        if (req.method() === 'PUT' && p === `/api/loadouts/${LID}`) {
          const sent = JSON.parse(req.postData() || '{}').name;
          await later(1200);
          name = sent;
          return json({ id: LID, name: sent, ownerUserId: 3, visibility: 'PRIVATE' });
        }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/${LID}`);
    await page.getByRole('button', { name: '✎ Rename' }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await box.fill('Day set');
    await box.press('Enter');
    await page.waitForTimeout(150);
    await box.pressSequentially(' two');
    await expect(page.locator('.sale-toast').first()).toContainText('Loadout renamed to "Day set".', { timeout: 8000 });
    // The rest of the name is still there to save.
    await expect(box).toHaveValue('Day set two');
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  });

  test('Rename: a loadout deleted in another tab says so, not "Not found"', async ({ page }) => {
    let deleted = false;
    await useJar(page, {
      read: ownLoadout(() => deleted),
      write: (p, req) => {
        if (req.method() === 'PUT' && p === `/api/loadouts/${LID}`) { deleted = true; return GONE; }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/${LID}`);
    await page.getByRole('button', { name: '✎ Rename' }).click({ timeout: 20_000 });
    const box = page.getByRole('textbox', { name: 'New loadout name' });
    await box.fill('Day set');
    await box.press('Enter');
    const t = page.locator('.sale-toast').first();
    await expect(t).toContainText('Could not rename "Night set".');
    await expect(t).toContainText('was deleted');
    await expect(t).not.toContainText('Not found');
    // Read again: the gone loadout's rename box and Delete are not still offered.
    await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0, { timeout: 8000 });
  });

  test('Delete: a loadout already deleted in another tab goes back to the list', async ({ page }) => {
    let deleted = false;
    await useJar(page, {
      read: ownLoadout(() => deleted),
      write: (p, req) => {
        if (req.method() === 'DELETE' && p === `/api/loadouts/${LID}`) { deleted = true; return GONE; }
        return json({ ok: true });
      },
    });
    await signIn(page, 3);
    await page.goto(`${JAR}/loadout/${LID}`);
    await page.getByRole('button', { name: 'Delete', exact: true }).click({ timeout: 20_000 });
    const t = page.locator('.sale-toast').first();
    await expect(t).toContainText('Loadout "Night set" was already deleted.');
    await expect(page).not.toHaveURL(new RegExp(`/loadout/${LID}`));
    await expect(page.getByRole('tab', { name: 'My Loadouts' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tab', { name: 'My Loadouts' })).toBeFocused();
  });
});
