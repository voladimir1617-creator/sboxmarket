// @ts-check
const { test, expect } = require('@playwright/test');

// What a buyer or seller in doubt reads before the step that matters.
// Every answer is stubbed, so nothing on the server changes.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const now = Date.now();
const DAY = 86_400_000;
const trade = (o) => ({ id: 41, itemId: 21, itemName: 'Police Hat', price: 4, feeAmount: 0.08, createdAt: now - 60000, updatedAt: now - 60000,
  unreadCount: 0, counterpartyName: 'dave', botManaged: false, protected: false, state: 'PENDING_SELLER_SEND', expiresAt: now + 3 * DAY, ...o });
const BUYING = { buyerUserId: ME.id, sellerUserId: 9 };
const SELLING = { buyerUserId: 9, sellerUserId: ME.id };

async function stub(page, routes = {}) {
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => {
    const path = new URL(r.request().url()).pathname;
    return r.fulfill(json(path in routes ? routes[path] : {}));
  });
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}
async function tradesTab(page, row, routes = {}) {
  await stub(page, { '/api/trades': [row], '/api/listings/delivery-policy': { sellerResponseDays: 3, buyerConfirmDays: 8 }, ...routes });
  await page.goto('/profile/trades');
  const el = page.locator('#trade-41');
  await el.waitFor({ timeout: 20_000 });
  return el;
}

for (const [who, side, says] of [
  ['buyer', BUYING, '$4.00 goes back to your wallet without a dispute. A dispute stops that automatic refund until staff decide.'],
  ['seller', SELLING, "A dispute stops that automatic refund: the buyer's money stays held, and you are not paid, until staff decide."],
]) {
  test(`before a dispute on an item not sent, the ${who} reads that the automatic refund stops`, async ({ page }) => {
    const row = await tradesTab(page, trade(side));
    await row.getByRole('button', { name: 'Dispute' }).click();
    await expect(page.getByTestId('dispute-unsent')).toContainText(says);
  });
}

test('a dispute on an item marked sent does not speak of that refund', async ({ page }) => {
  const row = await tradesTab(page, trade({ ...BUYING, state: 'PENDING_BUYER_CONFIRM', sentAt: now, expiresAt: now + 8 * DAY }));
  await row.getByRole('button', { name: 'Dispute' }).click();
  const dialog = page.getByRole('dialog', { name: 'Dispute this trade' });
  await expect(dialog).toContainText('funds stay locked');
  await expect(page.getByTestId('dispute-unsent')).toHaveCount(0);
});

test('a disputed item that was never sent says the automatic refund is stopped', async ({ page }) => {
  const row = await tradesTab(page, trade({ ...BUYING, state: 'DISPUTED', disputedBy: 'SELLER', expiresAt: null }));
  await expect(row).toContainText('the automatic refund is stopped until then');
});

test('leaving the Mark sent dialog leaves; only Mark sent marks it', async ({ page }) => {
  const sent = [];
  const row = await tradesTab(page, trade(SELLING));
  await page.route('**/api/trades/41/sent', (r) => { sent.push(1); return r.fulfill(json({ id: 41, state: 'PENDING_BUYER_CONFIRM' })); });
  const dialog = page.getByRole('dialog', { name: 'Mark trade as sent' });
  const open = () => row.locator('.trade-actions .buy-btn').click();

  await open();
  await expect(dialog.getByRole('button')).toHaveText(['Not sent yet', 'Mark sent', '✕']);
  await dialog.getByRole('button', { name: 'Not sent yet' }).click();
  await expect(dialog).toHaveCount(0);
  await open();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await open();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
  expect(sent).toHaveLength(0);

  // The link stays optional.
  await open();
  await dialog.getByRole('button', { name: 'Mark sent' }).click();
  await expect(dialog).toHaveCount(0);
  expect(sent).toHaveLength(1);
});

test('the seller\'s row names the automatic payout before sending', async ({ page }) => {
  const row = await tradesTab(page, trade(SELLING));
  await expect(row).toContainText('$3.92 (after the $0.08 fee) once the buyer confirms, or automatically 8 days after you mark it sent.');
});

test('the buyer\'s row says what to do if Steam holds the trade', async ({ page }) => {
  const row = await tradesTab(page, trade({ ...BUYING, state: 'PENDING_BUYER_CONFIRM', sentAt: now, expiresAt: now + 8 * DAY }));
  await expect(row).toContainText("If Steam holds the trade, don't confirm until the item arrives, and open a dispute before then if it still hasn't.");
});

test('Trade Protection says its catch next to its button', async ({ page }) => {
  const row = await tradesTab(page, trade(BUYING), { '/api/trades/41/protection': { tradeId: 41, protected: false, protection: null } });
  await row.getByRole('button', { name: /^Details of/ }).click();
  const panel = row.locator('.trade-protection-panel');
  await expect(panel.locator('.trade-protection-act')).toContainText('pauses all your purchases and withdrawals until staff decide. The fee is not refunded, and covers only this trade.');
  await panel.getByRole('button', { name: 'Terms and exceptions' }).click();
  await expect(panel).toContainText('If staff then decide for the seller, the refund is taken back.');
});

test('Request refund says the seller is paid and a refund is not certain', async ({ page }) => {
  const row = await tradesTab(page, trade({ ...BUYING, state: 'VERIFIED', settledAt: now, expiresAt: null }));
  await row.getByRole('button', { name: /^Details of/ }).click();
  await row.getByRole('button', { name: /Request refund/ }).click();
  await expect(page.getByRole('dialog', { name: 'Request a refund' }))
    .toContainText('The seller has already been paid for this trade, so a refund is not certain.');
});

test('the buy dialog says what is agreed to in two lines, with the Steam-hold advice behind them', async ({ page }) => {
  const item = { id: 21, name: 'Police Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 4 };
  const listing = { id: 7, listingType: 'BUY_NOW', status: 'ACTIVE', price: 4, sellerUserId: 9, sellerName: 'dave', listedAt: now, item };
  await stub(page, { '/api/items/21': item, '/api/listings/item/21': [listing], '/api/wallet': { id: 1, balance: 50, loggedIn: true },
    '/api/listings/delivery-policy': { sellerResponseDays: 3, buyerConfirmDays: 8 } });
  await page.goto('/item/21');
  await page.getByRole('button', { name: /Buy now/i }).first().click({ timeout: 20_000 });
  const dialog = page.getByRole('dialog', { name: 'Confirm purchase' });
  await expect(dialog.getByTestId('steam-hold-advice')).toContainText('open a dispute within 8 days of it being marked sent. After that the seller is paid automatically.');
  // Two lines say what matters; the rest is a press away. The Trade Protection catch stands at its own button (above).
  await expect(dialog).toContainText('Sent within 3 days, or your money back.');
  await expect(dialog).toContainText('You have 8 days from when it is marked sent to open a dispute.');
  await expect(dialog.getByTestId('steam-hold-advice')).toBeHidden();
  await dialog.getByText('How this works').click();
  await expect(dialog.getByTestId('steam-hold-advice')).toBeVisible();
});

const WALLET = { id: 1, username: 'carol', loggedIn: true, currency: 'USD', heldAmount: 0, saleHoldDays: 8, cardHoldDays: 7 };
for (const [name, money, note] of [
  ['rule off: all of it can go, bids too', { balance: 187.64, withdrawableNow: 187.64, bidsAmount: 56.23 }, '$56.23 of it is backing auctions'],
  ['rule off, some money held: only the overlap', { balance: 100, withdrawableNow: 50, heldAmount: 50, bidsAmount: 60 }, '$10.00 of it is backing auctions'],
  ['rule on: bids are already left out', { balance: 187.64, withdrawableNow: 131.41, bidsAmount: 56.23 }, null],
  ['nothing on bids', { balance: 20, withdrawableNow: 20, bidsAmount: 0 }, null],
]) {
  test(`withdraw page, ${name}`, async ({ page }) => {
    await stub(page, { '/api/wallet': { ...WALLET, ...money }, '/api/wallet/transactions': [], '/api/wallet/connect/status': { payoutsEnabled: true, simulated: true } });
    await page.goto('/wallet/withdraw');
    const hint = page.locator('.wallet-inline-hint', { hasText: 'available to withdraw' });
    await expect(hint).toBeVisible({ timeout: 20_000 });
    const overlap = page.getByTestId('withdraw-includes-bids');
    if (note) {
      await expect(overlap).toContainText(note);
      await expect(overlap).toContainText('If you withdraw that part, you can lose the auction.');
    } else await expect(overlap).toHaveCount(0);
  });
}

for (const [name, money, says] of [
  ['no bids', { balance: 49, withdrawableNow: 0, heldAmount: 49, bidsAmount: 0 }, 'You can spend it on the market meanwhile.'],
  ['bids backed by other money', { balance: 100, withdrawableNow: 51, heldAmount: 49, bidsAmount: 40 }, 'You can spend it on the market meanwhile.'],
  ['part of it backs a bid', { balance: 49, withdrawableNow: 0, heldAmount: 49, bidsAmount: 40 }, '$40.00 of it is the same money that is backing your bids. You can spend the rest on the market meanwhile.'],
  ['all of it backs a bid', { balance: 49, withdrawableNow: 0, heldAmount: 49, bidsAmount: 49 }, 'The same money is backing your bids, so you can’t spend it while you’re winning.'],
]) {
  test(`waiting money and bids are not counted as two sums: ${name}`, async ({ page }) => {
    await stub(page, { '/api/wallet': { ...WALLET, ...money }, '/api/wallet/transactions': [], '/api/wallet/connect/status': { payoutsEnabled: true, simulated: true } });
    await page.goto('/wallet/withdraw');
    const held = page.getByTestId('withdraw-held');
    await expect(held).toContainText(`$49.00 is waiting: `, { timeout: 20_000 });
    await expect(held).toContainText(says);
    expect((await held.innerText()).match(/spend/g)).toHaveLength(1);
  });
}

test('money in escrow shows in the wallet and the profile', async ({ page }) => {
  await stub(page, { '/api/wallet': { ...WALLET, balance: 20, escrowAmount: 9.18 }, '/api/wallet/transactions': [],
    '/api/profile/me': { user: ME, stats: { totalSold: 0, totalPurchased: 12.5, purchasesInEscrow: 9.18, net: -12.5 }, portfolio: { totalValue: 4 } } });
  await page.goto('/wallet');
  await expect(page.getByTestId('wallet-in-escrow')).toHaveText('$9.18 more is held in escrow for items you bought', { timeout: 20_000 });
  await page.goto('/profile');
  await expect(page.locator('.profile-facts > div', { hasText: 'In escrow, items you bought' })).toContainText('$9.18', { timeout: 20_000 });
});
