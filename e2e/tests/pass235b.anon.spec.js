// @ts-check
const { test, expect } = require('@playwright/test');
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

// Defect pass 235b: the market's filter drawer on a phone.
//  - "?" pressed inside the open drawer opened the shortcuts panel and shut
//    the drawer behind it; closing the panel then had nowhere to hand focus
//    back (the filter it came from was hidden) and dropped it on <body>.
//  - A tap on the sheet's blank space left focus on <body>; Escape then
//    closed the drawer and left focus there, at the top of the page, though
//    a tap on the backdrop hands it to the Filters button.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed, so no server data changes.
async function useJar(page) {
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
    if (req.method() !== 'GET') return r.fulfill(json({ ok: true }));
    return r.fallback();
  });
}

async function openDrawer(page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await useJar(page);
  await page.goto(`${JAR}/market`);
  await page.getByRole('button', { name: 'Open filters' }).click({ timeout: 20_000 });
  // Named "Close filters" while open, "Open filters" once shut.
  return page.getByRole('button', { name: /^(Open|Close) filters$/ });
}

test.describe('pass235b · phone filter drawer (real jar, writes stubbed)', () => {
  test('"?" inside the drawer: closing the shortcuts hands focus back to the filter, drawer still open', async ({ page }) => {
    const fab = await openDrawer(page);
    const limited = page.getByRole('radio', { name: /^Limited/ });
    await limited.click();
    await expect(limited).toBeFocused();
    await page.keyboard.press('Shift+Slash');
    const panel = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    await expect(panel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(fab).toHaveAttribute('aria-expanded', 'true');
    await expect(limited).toBeFocused();
  });

  test('"?" from the Filters button keeps the open drawer under the shortcuts', async ({ page }) => {
    const fab = await openDrawer(page);
    await expect(fab).toBeFocused();
    await page.keyboard.press('Shift+Slash');
    const panel = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: 'Close' }).click();
    await expect(panel).toHaveCount(0);
    await expect(fab).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('radio', { name: /^Limited/ })).toBeVisible();
  });

  test('Escape after a tap on the drawer\'s blank space hands focus to the Filters button', async ({ page }) => {
    const fab = await openDrawer(page);
    const sheet = page.locator('aside.sidebar');
    await expect(page.getByRole('radio', { name: /^Limited/ })).toBeVisible();
    const box = await sheet.boundingBox();
    if (!box) throw new Error('no drawer');
    // The sheet's top padding, by its grab handle: nothing focusable there.
    await page.mouse.click(box.x + box.width - 12, box.y + 4);
    await expect(fab).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(() => page.evaluate(() => document.activeElement === document.body)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(fab).toHaveAttribute('aria-expanded', 'false');
    await expect(fab).toBeFocused();
  });
});
