// @ts-check
// What a seller is told about money before he commits: bulk listing at Steam
// prices, the payout on an offer, and money still in its waiting time.
const { test, expect } = require('@playwright/test');
const { answer, questionText } = require('./ask');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true,
  email: 'me@example.com', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function signedIn(page, wallet = { balance: 100 }) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json(wallet)));
}

const row = (id, name, steamPrice) => ({ assetId: id, assetIds: [id], quantity: 1, name, type: 'Hat', iconUrl: null,
  tradable: true, marketable: true, category: 'Hats', rarity: 'Standard', catalogueId: Number(id),
  suggestedPrice: null, steamPrice, listedCount: 0, listableQuantity: 1, unlistableReason: null });

async function sellPage(page, reply) {
  await signedIn(page);
  await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({
    items: [row('901', 'Alpha Hat', 12.4), row('902', 'Beta Hat', 40), row('903', 'Gamma Hat', null)],
    count: 3, assetCount: 3, lastSyncedAt: Date.now() })));
  const sent = [];
  await page.route('**/api/steam/list-bulk', (r) => { const b = r.request().postDataJSON(); sent.push(b); return r.fulfill(json(reply(b))); });
  await page.goto('/sell');
  for (const n of ['Alpha Hat', 'Beta Hat', 'Gamma Hat']) {
    await page.getByRole('checkbox', { name: `Select ${n} for bulk listing` }).check({ force: true });
  }
  return sent;
}

test('several skins list at their own Steam prices, payout shown, the unpriced one kept', async ({ page }) => {
  const sent = await sellPage(page, (b) => ({ ok: b.assetIds.map((assetId) => ({ assetId, listingId: 1, status: 'ACTIVE' })), failed: [] }));
  await expect(page.getByText('Steam $40.00')).toBeVisible();
  await page.getByTestId('bulk-steam-prices').click();
  // 12.40 - 0.25 and 40.00 - 0.80, each fee rounded on its own.
  await expect(page.getByTestId('bulk-payout')).toContainText('You receive $51.35');
  await expect(page.getByTestId('bulk-payout')).toContainText('1 has no Steam price and will be left out');
  await page.getByRole('button', { name: 'List 2 at Steam prices' }).click();
  const said = await questionText(page);
  expect(said).toContain('Alpha Hat $12.40');
  expect(said).toContain('$51.35');
  await answer(page, 'List 2 items');
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toEqual({ assetIds: ['901', '902'], prices: { 901: 12.4, 902: 40 } });
  await expect(page.getByText('Listed 2 items at Steam prices.').first()).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Select Gamma Hat for bulk listing' })).toBeChecked();
});

test('bulk list names the percent he typed, and says why one failed', async ({ page }) => {
  await sellPage(page, (b) => ({ ok: b.assetIds.slice(1).map((assetId) => ({ assetId, listingId: 1, status: 'ACTIVE' })),
    failed: [{ assetId: '901', code: 'NOT_TRADABLE', message: 'Not tradable on Steam right now' }] }));
  await page.getByRole('textbox', { name: 'Bulk list price in USD' }).fill('10');
  await page.getByRole('spinbutton', { name: 'Bulk auto-accept percent' }).fill('29');
  await page.getByRole('button', { name: /^List 3 @/ }).click();
  const said = await questionText(page);
  expect(said).toContain('with 29% auto-accept');
  expect(said).toContain('$29.40');
  await answer(page, 'List 3 items');
  await expect(page.getByText(/Alpha Hat: Not tradable on Steam right now/).first()).toBeVisible();
});

test('bulk listing in Away Mode says buyers cannot see the items', async ({ page }) => {
  await sellPage(page, (b) => ({ ok: b.assetIds.map((assetId) => ({ assetId, listingId: 1, status: 'ACTIVE', hidden: true })), failed: [] }));
  await page.getByRole('textbox', { name: 'Bulk list price in USD' }).fill('10');
  await page.getByRole('button', { name: /^List 3 @/ }).click();
  await answer(page, 'List 3 items');
  await expect(page.getByText(/you're in Away Mode, so buyers can't see them/).first()).toBeVisible();
});

test('an offer shows the payout, a counter its payout and range, and Accept the next step', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([{ id: 41, listingId: 9, itemId: 5, itemName: 'Red Hat',
    amount: '80.00', askingPrice: '100.00', status: 'PENDING', author: 'BUYER', buyerName: 'Bob', createdAt: Date.now() }])));
  await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json([])));
  await page.route('**/api/offers/41/accept', (r) => r.fulfill(json({ finalPrice: 80 })));
  await page.goto('/offers');
  await expect(page.getByTestId('offer-net')).toHaveText('You receive $78.40', { timeout: 20_000 });
  const priceAt = () => page.locator('.offer-amt').evaluate((e) => Math.round(e.getBoundingClientRect().right));
  const before = await priceAt();
  await page.getByRole('button', { name: 'Counter', exact: true }).click();
  await expect(page.getByTestId('counter-net')).toContainText('You receive $88.20');
  expect(await priceAt(), 'the price stays where it was beside the open form').toBe(before);
  await page.getByRole('textbox', { name: 'Counter-offer amount' }).fill('120');
  await expect(page.getByTestId('counter-net')).toHaveText('Enter more than $80.00, up to your $100.00 price.');
  await page.getByRole('button', { name: 'Cancel counter' }).click();
  await page.locator('.offer-row').getByRole('button', { name: 'Accept', exact: true }).click();
  expect(await questionText(page)).toContain('Sell "Red Hat" for $80.00? Accepting sells it to Bob now. You receive after the 2% fee $78.40');
  await answer(page, 'Sell for $80.00');
  await expect(page.getByText(/Next: open Trades to finish the sale/).first()).toBeVisible();
});

test('withdrawing sale money that is still waiting is refused before the "You receive" question', async ({ page }) => {
  let asked = 0;
  await signedIn(page, { loggedIn: true, balance: 50, withdrawableNow: 10, heldAmount: 40, saleHoldDays: 8, cardHoldDays: 7,
    heldNextFreeAt: Date.now() + 5 * 86400_000 });
  await page.route('**/api/wallet/withdraw', (r) => { asked++; return r.fulfill(json({ status: 'COMPLETED' })); });
  await page.goto('/wallet/withdraw');
  await page.getByRole('textbox', { name: 'Withdrawal amount' }).fill('25', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Withdraw $25.00' }).click();
  await expect(page.locator('#wallet-error-msg')).toContainText('You can withdraw up to $10.00 now. More frees up on');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Max', exact: true }).click();
  await expect(page.locator('#wallet-error-msg')).toHaveCount(0);
  await page.getByRole('button', { name: 'Withdraw $10.00' }).click();
  await answer(page, 'Withdraw $10.00');
  await expect.poll(() => asked).toBe(1);
});

test('My Stall: one press fills the Steam price, and the return date moves without ending Away Mode', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([{ id: 9, price: '10.00', status: 'ACTIVE', listingType: 'BUY_NOW',
    hidden: true, listedAt: Date.now(), item: { id: 5, name: 'Red Hat', category: 'Hats', lowestPrice: 10, steamPrice: 12.4 } }])));
  const until = Date.now() + 5 * 86400_000;
  const writes = [];
  await page.route('**/api/listings/away', (r) => {
    if (r.request().method() === 'POST') { writes.push(r.request().postDataJSON()); return r.fulfill(json({ hidden: true, affected: 0 })); }
    return r.fulfill(json({ hidden: true, until }));
  });
  await page.goto('/me/stall');
  await page.getByRole('button', { name: 'Edit price of Red Hat' }).click({ timeout: 20_000 });
  await page.getByRole('button', { name: /^Steam price/ }).click();
  await expect(page.getByRole('textbox', { name: 'Price in US dollars' })).toHaveValue('12.40');

  await page.getByTestId('away-change-date').click();
  const d = new Date(Date.now() + 20 * 86400_000);
  const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  await page.getByLabel('Stall return date').fill(ymd);
  await page.getByRole('button', { name: 'Set', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0].hidden).toBe(true);
  expect(writes[0].until).toBe(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59).getTime());
});

test('a stack lists as many copies as he asks, and the payout counts each one', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({
    items: [{ ...row('911', 'Stack Hat', 1.25), assetIds: ['911', '912', '913'], quantity: 3, listableQuantity: 3, listableAssetIds: ['911', '912', '913'] }],
    count: 1, assetCount: 3, lastSyncedAt: Date.now() })));
  let sent;
  await page.route('**/api/steam/list-bulk', (r) => { sent = r.request().postDataJSON(); return r.fulfill(json({ ok: sent.assetIds.map((assetId) => ({ assetId, listingId: 1, status: 'ACTIVE' })), failed: [] })); });
  await page.goto('/sell');
  await page.getByRole('checkbox', { name: 'Select Stack Hat for bulk listing' }).check({ force: true });
  await page.getByLabel(/Copies of Stack Hat/).fill('3');
  await page.getByTestId('bulk-steam-prices').click();
  // 1.25 pays 1.22 after its own rounded fee, three times.
  await expect(page.getByTestId('bulk-payout')).toContainText('You receive $3.66');
  await page.getByRole('button', { name: 'List 3 at Steam prices' }).click();
  await answer(page, 'List 3 items');
  await expect.poll(() => sent?.assetIds).toEqual(['911', '912', '913']);
});

test('My Stall says a sale waits to be sent, and in Away Mode its toolbar buttons fit a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page);
  await page.route('**/api/profile/pending-actions', (r) => r.fulfill(json({ sellerTrades: 2 })));
  await page.route('**/api/listings/away', (r) => r.fulfill(json({ hidden: true, until: null })));
  await page.route('**/api/listings/my-stall**', (r) => r.fulfill(json([{ id: 5, price: 10.25, status: 'ACTIVE', listingType: 'BUY_NOW',
    sellerUserId: 1, listedAt: Date.now(), item: { id: 9, name: 'Alpha Hat', category: 'Hats', lowestPrice: 10.25 } }])));
  await page.goto('/me/stall');
  await expect(page.getByTestId('stall-to-send')).toContainText('2 sales waiting for you to send');
  await expect(page.getByTestId('stall-to-send').getByRole('link')).toHaveAttribute('href', '/profile/trades');
  await expect(page.getByRole('link', { name: 'Sell an item' })).toBeVisible();
  const cut = await page.locator('.stall-toolbar > .btn').evaluateAll((all) => all.filter((b) => b.scrollWidth > b.clientWidth + 1).map((b) => b.textContent));
  expect(cut).toEqual([]);
});
