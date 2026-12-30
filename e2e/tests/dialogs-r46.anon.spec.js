// @ts-check
// One pattern for the dialogs: a question before an offer is accepted, the two
// answers side by side on a phone, an x in the corner, one sentence in bold.
const { test, expect } = require('@playwright/test');
const { answer, question, questionText } = require('./ask');

const ME = { id: 1, steamId64: '76561190000000001', displayName: 'Tester', role: 'USER', signedIn: true };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const signedIn = async (page) => {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
};
const TRADE = { id: 41, itemId: 5, itemName: 'Red Hat', price: 4, feeAmount: 0.08, createdAt: Date.now(), updatedAt: Date.now(),
  expiresAt: Date.now() + 2 * 86400_000, buyerUserId: 9, sellerUserId: 1, counterpartyName: 'dave', state: 'PENDING_SELLER_SEND' };
const trades = async (page) => {
  await signedIn(page);
  await page.route('**/api/trades', (r) => r.fulfill(json([TRADE])));
  await page.goto('/profile/trades');
  const row = page.locator('#trade-41');
  await expect(row).toBeVisible({ timeout: 20_000 });
  const more = row.getByRole('button', { name: /^Details of/ });
  if (await more.isVisible()) await more.click();
  return row;
};

for (const path of ['/offers', '/profile/offers']) {
  test(`an ordinary offer is not accepted before the question is answered: ${path}`, async ({ page }) => {
    await signedIn(page);
    await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([{ id: 41, listingId: 9, itemId: 5, itemName: 'Red Hat', sellerUserId: 1,
      amount: '9.00', askingPrice: '10.00', status: 'PENDING', author: 'USER', buyerName: 'Bob', createdAt: Date.now() }])));
    await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json([])));
    let accepted = 0;
    await page.route('**/api/offers/41/accept', (r) => { accepted++; return r.fulfill(json({ finalPrice: 9 })); });
    await page.goto(path);
    const accept = page.locator('.buy-btn', { hasText: 'Accept' });
    await accept.click({ timeout: 20_000 });
    expect(await questionText(page)).toContain('Sell "Red Hat" for $9.00? Accepting sells it to Bob now. You receive after the 2% fee $8.82');
    await expect(question(page).getByRole('button', { name: 'Not now' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(question(page)).toHaveCount(0);
    await expect(accept).toBeFocused();
    await accept.click();
    await question(page).getByRole('button', { name: 'Close' }).click();
    await expect(question(page)).toHaveCount(0);
    expect(accepted).toBe(0);
    await accept.click();
    await answer(page, 'Sell for $9.00');
    await expect.poll(() => accepted).toBe(1);
  });
}

test('an asking price lowered under the offer is the price the question names', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([{ id: 41, listingId: 9, itemId: 5, itemName: 'Red Hat', sellerUserId: 1,
    amount: '9.00', askingPrice: '10.00', status: 'PENDING', author: 'USER', buyerName: 'Bob', createdAt: Date.now() }])));
  await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json([])));
  await page.route(/\/api\/listings\?.*itemId=5|\/api\/listings\/item\/5/, (r) => r.fulfill(json([{ id: 9, price: 8, sellerUserId: 1, listingType: 'BUY_NOW', item: { id: 5 } }])));
  await page.goto('/offers');
  await page.locator('.buy-btn', { hasText: 'Accept' }).click({ timeout: 20_000 });
  expect(await questionText(page)).toContain('Sell "Red Hat" for $8.00? Accepting sells it to Bob now. You receive after the 2% fee $7.84');
});

for (const width of [360, 390]) {
  test(`the two answers stand side by side at ${width}, clear of the x`, async ({ page }) => {
    await page.setViewportSize({ width, height: 740 });
    const row = await trades(page);
    await row.getByRole('button', { name: 'Cancel', exact: true }).click();
    const box = question(page);
    // Measured once the sheet has risen into place.
    await expect(box).toBeVisible();
    await box.evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)));
    const at = (name) => box.getByRole('button', { name, exact: true }).boundingBox();
    const [keep, cancel, x] = [await at('Keep trade'), await at('Cancel trade'), await at('Close')];
    expect(keep.y).toBe(cancel.y);
    expect(keep.x + keep.width).toBeLessThan(cancel.x);
    expect(Math.min(keep.height, cancel.height, x.height, x.width)).toBeGreaterThanOrEqual(44);
    const words = await box.locator('.ask-title').evaluate((e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().right; });
    expect(words).toBeLessThanOrEqual(x.x);
    await box.getByRole('button', { name: 'Close' }).click();
    await expect(box).toHaveCount(0);
  });
}

test('Dispute offers a way out that is not "Cancel", and one bold sentence', async ({ page }) => {
  const row = await trades(page);
  const dispute = row.getByRole('button', { name: 'Dispute', exact: true });
  const box = page.getByRole('dialog', { name: 'Dispute this trade' });
  for (const out of ['Keep trade as it is', 'Close']) {
    await dispute.click();
    await expect(page.getByLabel('Dispute reason')).toBeFocused();
    await expect(box.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
    await expect(box.locator('strong')).toHaveText(["A dispute stops that automatic refund: the buyer's money stays held, and you are not paid, until staff decide."]);
    await box.getByRole('button', { name: out }).click();
    await expect(box).toHaveCount(0);
    await expect(dispute).toBeFocused();
  }
});
