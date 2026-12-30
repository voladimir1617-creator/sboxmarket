// @ts-check
// A seller is told the truth before he hands a skin over: who sends the item,
// when it goes on sale, what a cancel costs, and what happens to a sale the
// buyer declined.
const { test, expect } = require('@playwright/test');
const { question, questionText, answer } = require('./ask');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true,
  email: 'me@example.com', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const DAY = 86_400_000;
const item = (id, name) => ({ id, name, category: 'Hats', rarity: 'Standard' });

async function signedIn(page, holdHours = 192) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 0 })));
  await page.route('**/api/listings/delivery-policy', (r) => r.fulfill(json({ sellerResponseDays: 3, buyerConfirmDays: 8, saleHoldDays: 8 })));
  await page.route('**/api/custody', (r) => r.fulfill(json({ custodial: true, mode: 'BOT_CUSTODY', holdHours })));
}
const steam = (page, n) => page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ count: n, assetCount: n, lastSyncedAt: Date.now(),
  items: Array.from({ length: n }, (_, i) => ({ assetId: String(i + 1), assetIds: [String(i + 1)], quantity: 1, name: 'Hat ' + (i + 1), type: 'Hat', iconUrl: null,
    tradable: true, marketable: true, category: 'Hats', rarity: 'Standard', catalogueId: i + 1, suggestedPrice: 5, steamPrice: null,
    listedCount: 0, listableQuantity: 1, listableAssetIds: [String(i + 1)], unlistableReason: null })) })));

test('with the bot on, an item from Platform Inventory is still the seller\'s to send', async ({ page }) => {
  await signedIn(page);
  await steam(page, 1);
  await page.route('**/api/listings/inventory*', (r) => r.fulfill(json([{ id: 9, assetId: null, sellerUserId: null, buyerUserId: 1, status: 'SOLD', price: 5, item: item(7, 'House Hat') }])));
  await page.goto('/sell?source=internal');
  await page.getByRole('button', { name: /House Hat/ }).first().click({ timeout: 20_000 });
  const terms = page.getByTestId('sell-obligations');
  await expect(terms).toContainText('send the buyer a Steam trade offer within 3 days');
  await expect(terms).not.toContainText('no trade offer for you to send');
  // The skin the bot collects from Steam is the bot's to send, after its hold.
  await page.goto('/sell?source=steam');
  await page.getByRole('button', { name: /Hat 1/ }).first().click();
  await expect(terms).toContainText('no trade offer for you to send');
  await expect(terms.locator('[data-line="live"]')).toHaveText('It goes on sale 8 days after our bot receives it. Until then you can cancel it, but not change its price.');
});

for (const [hours, words] of /** @type {[any, string][]} */ ([[192, '8 days after our bot receives it'], [24, '1 day after our bot receives it'], [36, '36 hours after our bot receives it'],
  [0, 'as soon as our bot has it and Steam lets it move'], [null, 'after a safety hold, once our bot has it']])) {
  test(`Sell and Help say the wait the server set: ${hours} hours`, async ({ page }) => {
    await signedIn(page, hours);
    await steam(page, 1);
    await page.goto('/sell');
    await expect(page.getByTestId('sell-deposit-steps')).toContainText('Your listing goes live ' + words, { timeout: 20_000 });
    await page.goto('/help?q=list an item');
    await expect(page.locator('.help-step', { hasText: 'Send the item to our bot' })).toContainText('goes live ' + words);
    await expect(page.locator('body')).toContainText('and the listing goes live ' + words);
    await expect(page.locator('body')).not.toContainText('{LIVE}');
  });
}

test('listing several says how many Steam offers come and when they go on sale', async ({ page }) => {
  await signedIn(page);
  await steam(page, 2);
  await page.route('**/api/steam/list-bulk', (r) => r.fulfill(json({ failed: [], ok: ['1', '2'].map((assetId) => ({ assetId, status: 'PENDING_ESCROW', escrowPending: true, depositOfferSent: true })) })));
  await page.goto('/sell');
  for (const n of [1, 2]) await page.getByRole('checkbox', { name: `Select Hat ${n} for bulk listing` }).check({ force: true });
  await page.getByRole('button', { name: 'List 2 items' }).click();
  const said = await questionText(page);
  expect(said).toContain('Our bot sends you 2 Steam trade offers, one for each item. Accept them all: a listing whose offer you don\'t accept is cancelled. The items go on sale 8 days after our bot receives them.');
  expect(said).toContain('change its price once it is on sale');
  await answer(page, 'List 2 items');
  await expect(page.getByText('accept every Steam trade offer from our bot, one for each item. They go on sale 8 days after our bot receives them.').first()).toBeVisible();
});

test('My Stall says when the bot has the items, and what cancelling them brings', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/listings/my-stall*', (r) => r.fulfill(json([])));
  let custody = [2, 2];
  await page.route('**/api/listings/my-stall/pending-escrow', (r) => r.fulfill(json(custody.map((step, i) => ({ listing: { id: i + 1, price: 5, item: item(i + 1, 'Hat ' + (i + 1)) },
    escrow: step === 2 ? { custodyState: 'IN_TRADE_PROTECTION', inTradeProtection: true, offerSent: true, itemLeftSeller: true, protectedUntilOn: '5 Jan 2027 (UTC)', message: 'We have it.' }
      : { custodyState: 'PENDING_DEPOSIT', offerSent: true, itemLeftSeller: false, message: 'Waiting.' } })))));
  await page.route('**/api/listings/my-stall/bot-custody', (r) => r.fulfill(json({ heldListingIds: [], returning: [] })));
  await page.goto('/me/stall');
  const panel = page.locator('.stall-held');
  await expect(panel).toContainText('With our bot, not on sale yet', { timeout: 20_000 });
  await expect(panel).toContainText('You can change a price once its listing is on sale');
  await expect(page.getByRole('heading', { name: 'Nothing on sale yet' })).toBeVisible();
  await expect(page.getByText('Your stall is empty')).toHaveCount(0);
  await panel.getByRole('button', { name: 'Cancel' }).first().click();
  expect(await questionText(page)).toContain('sends it back to your Steam with a trade offer when the hold ends, on 5 Jan 2027 (UTC).');
  await page.keyboard.press('Escape');
  custody = [2, 1];
  await page.reload();
  await expect(panel.locator('.bot-offer-title')).toContainText('Not on sale yet');
  custody = [1, 1];
  await page.reload();
  await expect(panel.locator('.bot-offer-title')).toContainText('Waiting for your item');
});

test('Cancel all says how many Steam offers bring the items back', async ({ page }) => {
  await signedIn(page);
  const l = (id) => ({ id, price: 5, status: 'ACTIVE', listingType: 'BUY_NOW', sellerUserId: 1, listedAt: Date.now(), item: item(id, 'Hat ' + id) });
  await page.route(/\/api\/listings\/my-stall(\?.*)?$/, (r) => r.fulfill(json(r.request().method() === 'DELETE' ? { cancelled: 3, skippedAuctions: 0, failed: 0 } : [l(1), l(2), l(3)])));
  await page.route('**/api/listings/my-stall/pending-escrow', (r) => r.fulfill(json([])));
  await page.route('**/api/listings/my-stall/bot-custody', (r) => r.fulfill(json({ heldListingIds: [1, 2], returning: [] })));
  await page.goto('/me/stall');
  await page.locator('summary', { hasText: /^More$/ }).click({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Cancel all' }).click({ timeout: 20_000 });
  expect(await answer(page, 'Cancel 3 listings')).toContain('Our bot sends 2 of them back to your Steam in 2 trade offers, one for each item. Accept every one.');
  await expect(page.getByText("Cancelled 3. Accept our bot's 2 Steam trade offers to get the items back.").first()).toBeVisible();
});

const trade = (more) => ({ id: 41, listingId: 5, itemId: 5, itemName: 'Bot Hat', buyerUserId: 2, sellerUserId: 1, counterpartyName: 'Bo', price: 2, feeAmount: 0.04,
  createdAt: Date.now(), updatedAt: Date.now(), sentAt: Date.now(), ...more });
async function trades(page, rows) {
  await signedIn(page);
  await page.route(/\/api\/trades(\?.*)?$/, (r) => r.fulfill(json(rows)));
  await page.goto('/profile/trades');
}

test('a bot sale the buyer declined tells the seller his item is safe and who decides when', async ({ page }) => {
  const at = Date.now() + 8 * DAY;
  await trades(page, [trade({ state: 'PENDING_BUYER_CONFIRM', botManaged: true, botDeliveryState: 'declined', expiresAt: at })]);
  const day = await page.evaluate((t) => new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }), at);
  await expect(page.locator('.trade-auto-banner')).toContainText(`The buyer declined the offer. Your item is safe with our bot. Nothing for you to do: if it stays so, our staff decide on ${day}.`, { timeout: 20_000 });
  await expect(page.locator('.trade-row')).not.toContainText('paid automatically');
});

test('a disputed bot sale does not ask the seller for a Steam link he never had', async ({ page }) => {
  await trades(page, [trade({ state: 'DISPUTED', botManaged: true, botDeliveryState: 'declined' }), trade({ id: 42, itemName: 'Hand Hat', state: 'DISPUTED' })]);
  const bot = page.locator('#trade-41'), hand = page.locator('#trade-42');
  await expect(bot).toContainText('Our bot sent the Steam offer', { timeout: 20_000 });
  await expect(bot).toContainText('the item has not gone to them');
  await expect(bot).not.toContainText('paste a link');
  await expect(hand).toContainText('paste a link to the Steam trade offer');
});

test('cancelling a sale names the item and says what it costs', async ({ page }) => {
  await trades(page, [trade({ state: 'PENDING_SELLER_ACCEPT', itemName: 'Hand Hat', sentAt: null, expiresAt: Date.now() + DAY })]);
  await page.getByRole('button', { name: /^Details of/ }).first().click({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Cancel', exact: true }).click({ timeout: 20_000 });
  await expect(question(page)).toHaveAccessibleName('Cancel the sale of "Hand Hat"?');
  expect(await questionText(page)).toContain('This counts against your public completion rate.');
});
