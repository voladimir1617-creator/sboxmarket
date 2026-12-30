// What an auction's own page says to its seller, its bidders and a would-be
// buyer, before and after the end. Made-up auction, every answer given here.
const { test, expect } = require('@playwright/test');

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const item = { id: 5, name: 'End Hat', rarity: 'Standard', category: 'Hats', lowestPrice: 0, isListed: true, supply: 8 };
const bid = (id, bidderUserId, amount, status) => ({ id, listingId: 71, bidderUserId, bidderName: bidderUserId ? 'me' : 'Bidder #1',
  amount, status, kind: 'MANUAL', createdAt: Date.now() - 60_000 });

/** Item 5 with auction 71, sold by user 9 and seen by user `me`. */
async function open(page, me, row, bids) {
  const s = { row: { id: 71, status: 'ACTIVE', listingType: 'AUCTION', price: 5, currentBid: null, bidCount: 0, sellerUserId: 9, sellerName: 'sam',
    listedAt: Date.now() - 9000, expiresAt: Date.now() + 3600_000, item, ...row }, bids, bidStatus: 200 };
  await page.addInitScript(() => {
    window.EventSource = class {
      constructor(u) { this.on = {}; if (/bids\/stream/.test(u)) window.stream = this; }
      addEventListener(k, f) { (this.on[k] = this.on[k] || []).push(f); }
      fire(k, data) { (this.on[k] || []).forEach(f => f({ data })); }
      close() {}
    };
  });
  await page.route('**/api/**', r => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', r => r.fulfill(json(me ? { id: me, signedIn: true, displayName: 'me',
    tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdefgh' } : { signedIn: false })));
  await page.route('**/api/wallet', r => r.fulfill(json({ id: 1, balance: 500, currency: 'USD' })));
  await page.route('**/api/items/5', r => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', r => r.fulfill(json(s.row.status === 'ACTIVE' ? [s.row] : [])));
  await page.route(/\/api\/listings\/71(\?|$)/, r => r.fulfill(json(s.row)));
  await page.route('**/api/bids/listing/71', r => r.fulfill(json(s.bidStatus === 200 ? s.bids : { code: 'DOWN' }, s.bidStatus)));
  await page.goto('/item/5?listing=71');
  await expect(page.locator('.auction-panel')).toContainText(/Time left|Status/);
  return s;
}
const ended = (more = {}) => ({ status: 'SOLD', expiresAt: Date.now() - 30_000, currentBid: 20, bidCount: 2, ...more });
const says = (page) => page.locator('.auction-panel');

test('a seller sees that the auction is theirs, without the lines written for buyers', async ({ page }) => {
  await open(page, 9, {}, []);
  await expect(page.getByTestId('own-auction')).toContainText('This is your auction.');
  await expect(page.getByLabel('Bid amount in US dollars')).toHaveCount(0);
  await expect(page.locator('.item-panel')).not.toContainText('Your wallet is charged');
  await expect(page.locator('.item-panel')).not.toContainText('Your payment');
});

test('a bidder reads that only a win is charged, at the end', async ({ page }) => {
  await open(page, 3, {}, []);
  await expect(page.getByTestId('own-auction')).toHaveCount(0);
  await expect(page.getByTestId('delivery-expectation-seller')).toContainText(/if you win, your wallet is charged when the auction ends/i);
  await expect(page.getByTestId('delivery-expectation-seller')).not.toContainText('straight away');
});

test('a sale is not called "no sale" while its final bids are unread', async ({ page }) => {
  const s = await open(page, 3, { currentBid: 20, bidCount: 1 }, [bid(1, 3, 20, 'WINNING')]);
  await expect(says(page)).toContainText('top bidder');
  s.bidStatus = 503;
  s.row = { ...s.row, ...ended({ bidCount: 1 }) };
  await page.evaluate(d => window.stream.fire('bid', JSON.stringify(d)),
    { listingId: 71, currentBid: '20.00', bidCount: 1, expiresAt: Date.now() - 100, status: 'SOLD' });
  await expect(says(page)).toContainText('settling');
  await expect(says(page)).not.toContainText('without a sale');
  s.bidStatus = 200;
  s.bids = [bid(1, 3, 20, 'WON')];
  await expect(says(page)).toContainText('You won this auction!', { timeout: 15_000 });
});

test('a read asked before the closing event and answered after it does not open the auction again', async ({ page }) => {
  const s = await open(page, 3, { currentBid: 20, bidCount: 1 }, [bid(1, 3, 20, 'WINNING')]);
  await expect(says(page)).toContainText('top bidder');
  // Every read asked before the end waits; those asked later get the ended auction.
  const waiting = [];
  await page.route(/\/api\/listings\/71(\?|$)/, r => {
    const was = json(s.row);
    if (s.row.status !== 'ACTIVE') return r.fulfill(was);
    waiting.push(() => r.fulfill(was));
  });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => waiting.length).toBeGreaterThan(0);
  s.bids = [bid(1, 3, 20, 'WON')];
  s.row = { ...s.row, ...ended({ bidCount: 1 }) };
  await page.evaluate(d => window.stream.fire('bid', JSON.stringify(d)),
    { listingId: 71, currentBid: '20.00', bidCount: 1, expiresAt: Date.now() - 100, status: 'SOLD' });
  await expect(says(page)).toContainText('You won this auction!');
  await Promise.all(waiting.map(answerNow => answerNow()));
  await page.waitForTimeout(500);
  await expect(says(page)).toContainText('You won this auction!');
  await expect(says(page)).not.toContainText('Auction extended');
});

test('a leader whose wallet could not be charged is told so', async ({ page }) => {
  await open(page, 3, ended({ currentBid: 15 }), [bid(2, 3, 20, 'LOST'), bid(1, null, 15, 'WON')]);
  await expect(says(page)).toContainText("Your $20.00 bid couldn't be charged to your wallet, so the next bidder won at $15.00.");
});

test('an ordinary loser is not told that', async ({ page }) => {
  await open(page, 3, ended(), [bid(2, null, 20, 'WON'), bid(1, 3, 15, 'LOST')]);
  await expect(says(page)).toContainText('Another bidder won at $20.00.');
});

test('with nobody able to pay, the leader and the seller each read their own side', async ({ page }) => {
  await open(page, 3, ended({ bidCount: 1 }), [bid(1, 3, 20, 'LOST')]);
  await expect(says(page)).toContainText("your $20.00 bid couldn't be charged to your wallet");
  await open(page, 9, ended({ bidCount: 1 }), [bid(1, null, 20, 'LOST')]);
  await expect(says(page)).toContainText('nobody was charged. The item is back in your inventory.');
});

test('an unsold item our bot held is not called back in the inventory', async ({ page }) => {
  const custody = { heldListingIds: [], returning: [] };
  await open(page, 9, ended({ bidCount: 0, currentBid: null }), []);
  // Registered after open()'s catch-all, so it answers first on the reload.
  await page.route('**/api/listings/my-stall/bot-custody', r => r.fulfill(custody.down ? json({}, 503) : json(custody)));
  custody.returning = [{ listingId: 71, state: 'OFFER_SENT', message: 'Our bot sent you a Steam trade offer with this item.' }];
  await page.reload();
  await expect(says(page)).toContainText('Auction ended with no bids. Our bot sent you a Steam trade offer with this item.');
  await expect(says(page)).not.toContainText('back in your inventory');
  custody.returning = []; custody.heldListingIds = [71];
  await page.reload();
  await expect(says(page)).toContainText('Our bot sends the item back to your Steam with a trade offer.');
  custody.heldListingIds = [];
  await page.reload();
  await expect(says(page)).toContainText('Auction ended with no bids. The item is back in your inventory.');
  // No answer: nothing is claimed.
  custody.down = true;
  await page.reload();
  await expect(says(page)).toContainText('Auction ended with no bids.');
  await expect(says(page)).not.toContainText('inventory');
});

test('an auction taken down says cancelled, not ended without a sale', async ({ page }) => {
  await open(page, 3, ended({ bidCount: 1, expiresAt: Date.now() + 3600_000 }), [bid(1, 3, 20, 'CANCELLED')]);
  await expect(says(page)).toContainText('This auction was cancelled. Nobody was charged.');
});

test('the note for an opened auction names a price only when it sold', async ({ page }) => {
  const other = { id: 80, status: 'ACTIVE', listingType: 'BUY_NOW', price: 9, sellerUserId: 8, sellerName: 'eve', listedAt: Date.now(), item };
  await open(page, 3, ended({ unsold: true }), [bid(1, null, 20, 'LOST')]);
  await page.route('**/api/listings/item/5*', r => r.fulfill(json([other])));
  const note = page.getByTestId('ended-link-note');
  await page.goto('/item/5?listing=71');
  await expect(note).toContainText('has ended without a sale.');
  await expect(note).not.toContainText('$20');
  await page.route(/\/api\/listings\/71(\?|$)/, r => r.fulfill(json({ id: 71, status: 'CANCELLED', listingType: 'AUCTION', price: 5, currentBid: 20, bidCount: 1, sellerUserId: 9, item })));
  await page.goto('/item/5?listing=71');
  await expect(note).toContainText('was cancelled.');
  await expect(note).not.toContainText('$20');
});

test('the result does not tell a winner to confirm, or a seller to send, what our bot may deliver', async ({ page }) => {
  await open(page, 3, ended(), [bid(1, 3, 20, 'WON')]);
  await expect(says(page)).toContainText('The item comes as a Steam trade offer. Follow it in Profile → Trades.');
  await expect(says(page)).not.toContainText('to confirm');
  await page.unrouteAll();
  await open(page, 9, ended(), [bid(1, null, 20, 'WON')]);
  await expect(says(page)).toContainText('Your auction sold for $20.00. Profile → Trades shows what happens next.');
  await expect(says(page)).not.toContainText('to send the item');
});

test('a cap the server skipped is not promised to an outbid bidder, and stopping it names their own bid', async ({ page }) => {
  const mine = { ...bid(1, 3, 2, 'OUTBID'), kind: 'AUTO', maxAmount: 30 };
  const s = await open(page, 3, { currentBid: 5, bidCount: 2 }, [bid(2, null, 5, 'WINNING'), mine]);
  await expect(says(page)).toContainText('$30.00 — it stopped when you were outbid. To use it again, place a new bid with a cap.');
  await expect(says(page)).not.toContainText('keep you on top');
  await page.route('**/api/bids/auto/1/cancel', r => r.fulfill(json({ cancelled: 1 })));
  await says(page).getByText('cancel', { exact: true }).click();
  await page.locator('.ask-confirm').click();
  await expect(page.getByText('your standing bid of $2.00 is still in.')).toBeVisible();
  // The leader's cap does work.
  s.bids = [{ ...mine, status: 'WINNING', amount: 5 }];
  await page.reload();
  await expect(says(page)).toContainText("we'll keep you on top up to this amount while your wallet covers it.");
});

test('a last-minute bid says where the new end time is shown', async ({ page }) => {
  await open(page, 3, { currentBid: 5, bidCount: 1, expiresAt: Date.now() + 10_000 }, [bid(1, 3, 5, 'WINNING')]);
  await page.evaluate(d => window.stream.fire('bid', JSON.stringify(d)),
    { listingId: 71, currentBid: '6.00', bidCount: 2, expiresAt: Date.now() + 30_000, status: 'ACTIVE' });
  const note = says(page).getByText('Auction extended');
  await expect(says(page)).toContainText('a bid in the last 30 seconds moved the end. The clock below shows the new time.');
  expect((await note.boundingBox()).y).toBeLessThan((await says(page).locator('.auction-timer').boundingBox()).y);
});

test('an auction without bids taken down early was cancelled, one that ran out was not', async ({ page }) => {
  const other = { id: 80, status: 'ACTIVE', listingType: 'BUY_NOW', price: 9, sellerUserId: 8, sellerName: 'eve', listedAt: Date.now(), item };
  const s = await open(page, 3, {}, []);
  await page.route('**/api/listings/item/5*', r => r.fulfill(json([other])));
  const down = { status: 'SOLD', unsold: true, currentBid: null, bidCount: 0 };
  // Heard live, before the page has read when it was closed.
  s.row = { ...s.row, ...down, soldAt: Date.now() };
  await page.evaluate(d => window.stream.fire('bid', JSON.stringify(d)), { listingId: 71, bidCount: 0, expiresAt: s.row.expiresAt, status: 'SOLD' });
  await expect(says(page)).toContainText('This auction was cancelled.');
  // Still so once its end time has passed.
  s.row = { ...s.row, soldAt: Date.now() - 60_000, expiresAt: Date.now() - 30_000 };
  await page.reload();
  await expect(says(page)).toContainText('This auction was cancelled.');
  await expect(page.getByTestId('ended-link-note')).toContainText('The auction you opened was cancelled.');
  s.row = { ...s.row, soldAt: Date.now() - 10_000 };
  await page.reload();
  await expect(says(page)).toContainText('Auction ended with no bids');
  await expect(page.getByTestId('ended-link-note')).toContainText('has ended without a sale.');
});

test('a seller seen a minute ago is online on a phone whose clock is an hour fast', async ({ page }) => {
  await page.addInitScript(() => { const now = Date.now.bind(Date); Date.now = () => now() + 3600_000; });
  await open(page, 3, {}, []);
  await page.route('**/api/sellers/trust*', r => r.fulfill(json({ 9: { lastSeenAt: Date.now() - 60_000, completedTrades: 0 } })));
  // The page reads the server's clock from this answer's Date header.
  await page.route('**/api/wallet', r => r.fulfill({ ...json({ id: 1, balance: 500, currency: 'USD' }), headers: { Date: new Date().toUTCString() } }));
  await page.reload();
  await expect(page.locator('.item-panel').getByText('Online', { exact: true })).toBeVisible();
});

test('Active Bids counts as auto-raising only the bids that lead', async ({ page }) => {
  await open(page, 3, {}, []);
  const row = (id, status) => ({ id, listingId: id, status, kind: 'AUTO', amount: 2, maxAmount: 30, itemId: 5, itemName: 'End Hat', listingCurrentBid: 5, listingExpiresAt: Date.now() + 3600_000 });
  await page.route('**/api/bids/my-active', r => r.fulfill(json([row(1, 'WINNING'), row(2, 'OUTBID')])));
  await page.goto('/profile/autobids');
  await expect(page.getByText('1 auto-raising', { exact: true })).toBeVisible();
});

test('the bid that could not be paid is marked, and the price under it explained', async ({ page }) => {
  await open(page, 9, ended({ currentBid: 4, bidCount: 3 }),
    [{ ...bid(3, null, 90, 'LOST'), mark: 'UNPAID' }, { ...bid(2, null, 4, 'WON'), bidderName: 'Bidder #2' }]);
  await expect(says(page)).toContainText('Your auction sold for $4.00');
  await expect(says(page)).toContainText("The $90.00 bidder couldn't pay, so the next bidder who could pay won at $4.00.");
  await expect(page.locator('.auction-history-row').nth(0)).toContainText('not paid');
  await expect(page.locator('.auction-history-row').nth(1)).not.toContainText('not paid');
});

test('the bid of someone who left is marked withdrawn', async ({ page }) => {
  await open(page, 9, { currentBid: 4, bidCount: 1 },
    [{ ...bid(2, null, 12, 'CANCELLED'), mark: 'WITHDRAWN' }, { ...bid(1, null, 4, 'WINNING'), bidderName: 'Bidder #2' }]);
  await expect(page.locator('.auction-history-row').nth(0)).toContainText('withdrawn');
  await expect(page.locator('.auction-history-row').nth(1)).not.toContainText('withdrawn');
  await expect(says(page)).not.toContainText("couldn't pay");
});
