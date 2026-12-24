// @ts-check
const { test, expect } = require('@playwright/test');

// A cart can mix items a seller has to send with items SkinBox holds itself.
// Only the first kind opens a trade, so a buyer of a mixed cart landed on
// Trades with fewer rows than items bought, and a buyer of only SkinBox items
// landed on an empty Trades tab. The checkout answer is stubbed: this is about
// what the page says and where it goes, not the money.
async function checkout(page, wanted) {
  await page.goto('/');
  await page.waitForLoadState('load');
  const rows = await page.evaluate(async () => (await (await fetch('/api/listings?sort=price_asc')).json()));
  const all = (rows.items || rows).filter(l => l.listingType !== 'AUCTION');
  const me = 1;
  const pick = [
    ...all.filter(l => l.sellerUserId == null).slice(0, wanted.house),
    ...all.filter(l => l.sellerUserId != null && l.sellerUserId !== me).slice(0, wanted.seller),
  ];
  expect(pick).toHaveLength(wanted.house + wanted.seller);
  await page.route('**/api/cart/checkout', r => r.fulfill({ json: {
    successful: pick.length, failed: 0,
    results: pick.map(l => ({ listingId: l.id, status: 'OK', price: l.price })),
  } }));
  await page.route('**/api/auth/steam/me', async r => {
    const res = await r.fetch(); const body = await res.json();
    return r.fulfill({ response: res, json: { ...body, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdefgh' } });
  });
  await page.route('**/api/wallet', async r => {
    const res = await r.fetch(); const body = await res.json();
    return r.fulfill({ response: res, json: { ...body, balance: 500 } });
  });
  await page.evaluate(async ids => {
    const csrf = decodeURIComponent((document.cookie.match(/sbox_csrf=([^;]+)/) || [])[1] || '');
    const headers = { 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' };
    await fetch('/api/cart', { method: 'DELETE', headers });
    for (const id of ids) await fetch('/api/cart/' + id, { method: 'POST', headers });
  }, pick.map(l => l.id));
  await page.goto('/cart');
  await page.getByRole('button', { name: /^Checkout/ }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Confirm purchase' });
  await expect(dialog).toBeVisible();
  const text = await dialog.innerText();
  await dialog.getByRole('button', { name: /^Confirm/ }).click();
  return text;
}

test('a mixed cart says how many items skipped escrow and opens Trades', async ({ page }) => {
  const dialog = await checkout(page, { house: 1, seller: 2 });
  expect(dialog).toContain('SkinBox');
  await expect(page.getByText(/Bought 3 items · 1 now in your Platform Inventory/).first()).toBeVisible();
  await expect(page).toHaveURL(/\/profile\/trades$/);
});

test('a cart of only SkinBox items opens the inventory they are in, not an empty Trades tab', async ({ page }) => {
  await checkout(page, { house: 2, seller: 0 });
  await expect(page.getByText(/Bought 2 items · now in your Platform Inventory/).first()).toBeVisible();
  await expect(page).toHaveURL(/\/sell/);
  await expect(page.getByRole('button', { name: /^Platform Inventory/ })).toHaveAttribute('aria-pressed', 'true');
});
