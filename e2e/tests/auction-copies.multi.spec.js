// @ts-check
const { test, expect } = require('@playwright/test');
const H = require('./multi/helpers');

// One item, several copies up for auction. The list is sorted by price, so a
// winning bid moved the copy down it and the bid panel jumped to another copy
// with "You were outbid": people bid twice. The panel now stays on the copy
// the visitor chose or bid on until they press another one.

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const panel = (page) => page.locator('[data-auction-panel]');
const chosen = (page) => page.getByTestId('auction-copies').locator('[aria-pressed="true"]');
const amount = (page) => page.getByLabel('Bid amount in US dollars');

/** Item with 2+ running auctions, none sold by or bid on by this user. */
async function manyCopies(page, meId) {
  const rows = await (await page.request.get('/api/listings?type=AUCTION&limit=100')).json();
  const ids = [...new Set(rows.map((l) => l.item.id))];
  for (const id of ids) {
    const all = await (await page.request.get(`/api/listings/item/${id}`)).json();
    const auctions = all.filter((l) => l.listingType === 'AUCTION' && l.expiresAt - Date.now() > 600_000);
    if (auctions.length > 1 && auctions.every((l) => l.sellerUserId !== meId && l.buyNowPrice == null)) return { id, all, auctions };
  }
  test.skip(true, 'no item with several auctions on this server');
  return null;
}

/** Made-up item 5 on a real page: every read this page needs, answered here. */
async function fakeItem(page, { me = null, listings, bids = {}, active = [] }) {
  const item = { id: 5, name: 'Copy Hat', rarity: 'Standard', category: 'Hats', lowestPrice: 1, isListed: true, supply: 8 };
  const state = { listings: listings.map((l) => ({ status: 'ACTIVE', sellerName: 'seller' + l.id, sellerUserId: 800 + l.id,
    listedAt: Date.now() - 9000, bidCount: 0, currentBid: null, expiresAt: l.listingType === 'AUCTION' ? Date.now() + 7200_000 : null, item, ...l })), bids, active, posts: [], gone: {} };
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(me ? { signedIn: true, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdefgh', ...me } : { signedIn: false })));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: 500, currency: 'USD' })));
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/bids/stream/*', (r) => r.fulfill({ status: 200, contentType: 'text/event-stream', body: 'event: replaced\ndata: x\n\n' }));
  await page.route('**/api/bids/listing/*', (r) => r.fulfill(json(state.bids[r.request().url().split('/').pop()] || [])));
  await page.route('**/api/bids/my-active', (r) => r.fulfill(json(state.active)));
  await page.route('**/api/bids', (r) => { state.posts.push(r.request().postDataJSON()); return r.fulfill(json({ id: 1, status: 'WINNING', amount: r.request().postDataJSON().amount })); });
  await page.route(/\/api\/listings\/\d+(\?|$)/, (r) => {
    const id = Number(new URL(r.request().url()).pathname.split('/').pop());
    const l = state.listings.find((x) => x.id === id) || state.gone[id];
    return r.fulfill(l ? json(l) : json({ code: 'NOT_FOUND' }, 404));
  });
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json(state.listings)));
  return state;
}
const auction = (id, price, more = {}) => ({ id, price, listingType: 'AUCTION', ...more });

test('a winning bid stays on its own copy through the refresh, a reload and Back', async ({ browser, baseURL }) => {
  const u = await H.signIn(browser, baseURL, 4);
  const { page } = u;
  await H.setTradeUrlViaApi(u);
  await H.depositViaUi(u, '$100');
  const { id, auctions } = await manyCopies(page, 4);
  const first = auctions[0];
  await page.goto(`/item/${id}`);
  await expect(chosen(page)).toContainText(`#${first.id}`);
  const bid = (Math.max(...auctions.map((l) => Number(l.currentBid || l.price))) + 1).toFixed(2);
  const reread = page.waitForResponse((r) => r.url().includes(`/api/listings/item/${id}`));
  await amount(page).fill(bid);
  await panel(page).getByRole('button', { name: /^(Place Bid|Raise my bid)$/ }).click();
  // A Buy Now copy may be cheaper than this bid, and the demo data may already
  // have this user in front: those questions have their own tests.
  const ask = page.getByRole('button', { name: /anyway$|^Raise to / });
  await expect(ask.or(page.getByText(/placed\./))).toBeVisible();
  if (await ask.isVisible()) await ask.click();
  await reread;
  const mine = async () => {
    await expect(chosen(page)).toContainText(`#${first.id}`);
    await expect(panel(page)).toContainText(`You're the top bidder on #${first.id}`);
    await expect(panel(page)).not.toContainText('You were outbid');
    await expect(panel(page).locator('.auction-bid')).toHaveText(`$${bid}`);
  };
  await mine();
  await page.waitForTimeout(1500);
  await mine();
  await page.reload();
  await mine();
  await page.goto('/help');
  await page.goBack();
  await mine();
  await u.context.close();
});

test('only the visitor moves the panel, and each copy keeps its own clock and state', async ({ page }) => {
  const state = await fakeItem(page, { me: { id: 9, displayName: 'Me' },
    listings: [auction(41, 1), auction(42, 2, { currentBid: 2.5, bidCount: 2, expiresAt: Date.now() + 3 * 86400_000 + 5000 }), auction(43, 3)],
    bids: { 42: [{ id: 2, amount: 2.5, bidderName: 'Bidder #1', status: 'WINNING', createdAt: Date.now() }, { id: 1, amount: 2.2, bidderUserId: 9, status: 'OUTBID', createdAt: Date.now() - 5 }] },
    active: [{ id: 1, listingId: 42, status: 'OUTBID', amount: 2.2 }] });
  await page.goto('/item/5');
  const copy = (n) => page.getByTestId('auction-copies').getByRole('button', { name: `#${n}` });
  await expect(chosen(page)).toContainText('#41');
  await expect(panel(page)).not.toContainText('You were outbid');
  await expect(copy(42)).toContainText('Outbid');
  await expect(copy(42)).toContainText(/3d(?! 0h)/);
  await expect(copy(41)).toContainText('01:59');
  await copy(42).click();
  await expect(panel(page)).toContainText('You were outbid on #42');
  await expect(panel(page).locator('.auction-timer')).toHaveText('3d');
  await expect(page).toHaveURL(/\/item\/5\?listing=42$/);
  state.listings.reverse();
  await page.reload();
  await expect(chosen(page)).toContainText('#42');
});

test('a chosen copy that ends stays on show with its result', async ({ page }) => {
  const state = await fakeItem(page, { me: { id: 9, displayName: 'Me' }, listings: [auction(41, 1), auction(42, 2)],
    bids: { 41: [{ id: 3, amount: 1.5, bidderUserId: 9, status: 'WINNING', createdAt: Date.now() }] } });
  await page.addInitScript(() => { const real = window.setInterval; window.setInterval = (f, ms, ...a) => real(f, ms === 8000 ? 500 : ms, ...a); });
  await page.goto('/item/5');
  await amount(page).focus();
  await expect(panel(page)).toContainText("You're the top bidder on #41");
  // Another bidder wins it; the page finds out by its own timed read.
  state.gone[41] = { ...state.listings[0], status: 'SOLD', currentBid: 1.75, bidCount: 2 };
  state.bids[41] = [{ id: 4, amount: 1.75, bidderName: 'Bidder #1', status: 'WON', createdAt: Date.now() }, { id: 3, amount: 1.5, bidderUserId: 9, status: 'LOST', createdAt: Date.now() - 5 }];
  state.listings.shift();
  await expect(panel(page)).toContainText('Another bidder won at $1.75', { timeout: 15_000 });
  await expect(page.getByTestId('ended-link-note')).toContainText('has ended at $1.75');
  await expect(amount(page)).toHaveCount(0);
  await page.reload();
  await expect(panel(page)).toContainText('Another bidder won at $1.75');
  await page.getByTestId('auction-copies').getByRole('button', { name: '#42' }).click();
  await expect(amount(page)).toBeVisible();
  await expect(page.getByTestId('ended-link-note')).toHaveCount(0);
});

for (const [who, meId, words] of [['winner', 9, 'You won this auction!'], ['seller', 841, 'Your auction sold for $1.75']]) {
  test(`the ${who} opening the ended copy reads its result, not another copy`, async ({ page }) => {
    const state = await fakeItem(page, { me: { id: meId, displayName: 'Me' }, listings: [auction(42, 2)],
      bids: { 41: [{ id: 4, amount: 1.75, bidderUserId: meId === 9 ? 9 : null, bidderName: 'Bidder #1', status: 'WON', createdAt: Date.now() }] } });
    state.gone[41] = { ...state.listings[0], id: 41, sellerUserId: 841, status: 'SOLD', currentBid: 1.75, bidCount: 1 };
    await page.goto('/item/5?listing=41');
    await expect(panel(page)).toContainText(words);
    await expect(amount(page)).toHaveCount(0);
  });
}

test('a listing that is gone altogether is said, with no other copy in its place', async ({ page }) => {
  await fakeItem(page, { me: { id: 9, displayName: 'Me' }, listings: [auction(42, 2)] });
  await page.goto('/item/5?listing=41');
  await expect(page.getByTestId('ended-link-note')).toContainText('The listing you opened is not available');
  await expect(amount(page)).toHaveCount(0);
});

test('a bid over the Buy Now price of another copy asks first and names that price', async ({ page }) => {
  const state = await fakeItem(page, { me: { id: 9, displayName: 'Me' },
    listings: [auction(41, 0.2), { id: 44, price: 0.46, listingType: 'BUY_NOW' }] });
  await page.goto('/item/5');
  const place = panel(page).getByRole('button', { name: 'Place Bid' });
  await amount(page).fill('30');
  await place.click();
  const box = page.getByRole('alertdialog', { name: 'Bid more than the Buy Now price?' });
  await expect(box).toContainText('can be bought right now for $0.46');
  await expect(box).toContainText('Your bid is $30.00');
  await box.getByRole('button', { name: 'Go back' }).click();
  await expect(box).toHaveCount(0);
  expect(state.posts).toEqual([]);
  await expect(amount(page)).toHaveValue('30');
  // An automatic bid can climb past it just the same.
  await amount(page).fill('0.3');
  await page.getByLabel('Auto-bid maximum cap in US dollars').fill('5');
  await place.click();
  await expect(box).toContainText('Your auto-bid can go up to $5.00');
  await box.getByRole('button', { name: 'Bid $0.30 anyway' }).click();
  await expect.poll(() => state.posts).toEqual([{ listingId: 41, amount: 0.3, maxAmount: 5 }]);
  // At or under that price there is nothing to ask.
  await amount(page).fill('0.46');
  await place.click();
  await expect.poll(() => state.posts.length).toBe(2);
});

test('a bid list read before the bid cannot say outbid after it', async ({ page }) => {
  const me = { id: 9, displayName: 'Me' };
  const state = await fakeItem(page, { me, listings: [auction(41, 1, { currentBid: 1.5, bidCount: 2 })] });
  const old = [{ id: 2, amount: 1.5, bidderName: 'Bidder #1', status: 'WINNING', createdAt: Date.now() }, { id: 1, amount: 1.2, bidderUserId: 9, status: 'OUTBID', createdAt: Date.now() - 5 }];
  const late = [];
  await page.route('**/api/bids/listing/41', async (r) => {
    if (!state.posts.length) { late.push(r); return; }   // still on their way when the bid lands
    await r.fulfill(json([{ id: 3, amount: 2, bidderUserId: 9, status: 'WINNING', createdAt: Date.now() }, ...old.map((b) => ({ ...b, status: 'OUTBID' }))]));
  });
  await page.goto('/item/5');
  await amount(page).fill('2');
  await panel(page).getByRole('button', { name: 'Place Bid' }).click();
  await expect(panel(page)).toContainText("You're the top bidder");
  for (const r of late) await r.fulfill(json(old));
  await page.waitForTimeout(700);
  // Read once: the next timed read would put a wrong answer right again.
  const words = await panel(page).innerText();
  expect(words).toContain("You're the top bidder");
  expect(words).not.toContain('You were outbid');
});

test('a SkinBox auction needs no trade URL and its win points at the inventory', async ({ page }) => {
  const house = auction(41, 1, { sellerUserId: null, sellerName: 'SkinBox' });
  const state = await fakeItem(page, { me: { id: 9, displayName: 'Me', tradeUrl: '' }, listings: [house] });
  await page.goto('/item/5');
  await amount(page).fill('1');
  await expect(panel(page).getByRole('button', { name: 'Place Bid' })).toBeEnabled();
  state.gone[41] = { ...state.listings.shift(), status: 'SOLD', currentBid: 1, bidCount: 1 };
  state.bids[41] = [{ id: 4, amount: 1, bidderUserId: 9, status: 'WON', createdAt: Date.now() }];
  await page.goto('/item/5?listing=41');
  await expect(panel(page)).toContainText('The item is in your Platform Inventory');
});

test('a market card opens the auction it showed, not the cheapest one', async ({ page }) => {
  const state = await fakeItem(page, { listings: [auction(41, 1), auction(42, 2)] });
  await page.route(/\/api\/listings(\?|$)/, (r) => r.fulfill(json([state.listings[1]])));
  await page.goto('/market');
  await page.locator('.grid-card .grid-card-link').first().click();
  await expect(chosen(page)).toContainText('#42');
});
