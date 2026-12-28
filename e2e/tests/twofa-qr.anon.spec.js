// @ts-check
const { createHash } = require('crypto');
const { test, expect } = require('@playwright/test');

/**
 * Two-step sign-in setup shows a QR code, drawn in the browser. The secret is
 * inside it, so no request may carry it anywhere.
 */

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const URL_ = `otpauth://totp/SkinBox%3Acarol%40example.com?secret=${SECRET}&issuer=SkinBox&algorithm=SHA1&digits=6&period=30`;
// SHA-256 of the modules, row by row as 0 and 1, that the npm "qrcode" library
// draws for URL_ (level M, mask 2). A code that scans to anything else fails here.
const MODULES = 49;
const EXPECTED = '173e76abc73ca64d85f71a83c147ac28e8367948b047e12fb0fc6d99e258a23a';
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

async function openSetup(page) {
  await page.request.get('/api/auth/steam/dev-login?userId=5&next=/');
  await page.route('**/api/profile/2fa/enroll', (r) => r.fulfill(json({ secret: SECRET, otpauthUrl: URL_ })));
  await page.goto('/profile/personal');
  await page.getByRole('button', { name: /Enable 2FA/i }).first().click({ timeout: 15_000 });
  const qr = page.getByRole('img', { name: 'QR code for your authenticator app' });
  await expect(qr).toBeVisible();
  return qr;
}

test('the QR code holds the setup link, and the secret is sent nowhere', async ({ page }) => {
  const leaks = [];
  page.on('request', (r) => { if (r.url().includes(SECRET) || (r.postData() || '').includes(SECRET)) leaks.push(r.url()); });
  const qr = await openSetup(page);
  const modules = await qr.locator('path').evaluate((el, size) => {
    const dark = new Set([...(el.getAttribute('d') || '').matchAll(/M(\d+) (\d+)/g)].map((m) => `${+m[1] - 4},${+m[2] - 4}`));
    let out = '';
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) out += dark.has(`${x},${y}`) ? '1' : '0';
    return out;
  }, MODULES);
  expect(createHash('sha256').update(modules).digest('hex')).toBe(EXPECTED);
  // The quiet border scanners need: four modules on every side.
  await expect(qr).toHaveAttribute('viewBox', `0 0 ${MODULES + 8} ${MODULES + 8}`);
  await expect(page.getByText(SECRET)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Add to authenticator app' })).toHaveAttribute('href', URL_);
  expect(leaks).toEqual([]);
});

test('on a phone the QR code fits the screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const qr = await openSetup(page);
  const box = await qr.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
