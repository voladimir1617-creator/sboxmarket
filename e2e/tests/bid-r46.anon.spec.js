// @ts-check
const { test, expect } = require('@playwright/test');

// A leader's cap and bid, and "outbid" on every page (2026-12-30). Answers are stubbed.
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ME = 3, NOW = Date.now(), DAY = 864e5;
const item = { id: 5, name: 'Cap Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 10, isListed: true, supply: 1 };
const bid = (id, mine, amount, status, cap) => ({ id, listingId: 70, bidderUserId: mine ? ME : null, bidderName: mine ? 'carol' : 'Bidder #1',
  amount, status, kind: cap ? 'AUTO' : 'MANUAL', maxAmount: cap || null, createdAt: NOW - 60_000 + id });

async function open(page, path, bids = []) {
  await page.addInitScript(() => {
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
    // The bell asks every 25 s.
    const real = window.setInterval;
    // @ts-ignore
    window.setInterval = (f, ms, ...a) => real(f, ms === 25000 ? 300 : ms, ...a);
  });
  const s = { bids, placed: [], caps: [], capAnswer: null, notes: [], row: { id: 70, status: 'ACTIVE', listingType: 'AUCTION', price: 4, currentBid: bids[0]?.amount,
    bidCount: bids.length, sellerUserId: 9, sellerName: 'sam', listedAt: NOW - 9000, expiresAt: NOW + DAY, item } };
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ id: ME, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, steamId64: '1',
    tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=AbCdEf12' })));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ id: 1, balance: 100, currency: 'USD' })));
  await page.route('**/api/items/5', (r) => r.fulfill(json(item)));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([s.row])));
  await page.route(/\/api\/listings\/70(\?|$)/, (r) => r.fulfill(json(s.row)));
  await page.route('**/api/bids/stream/*', (r) => r.abort());
  await page.route('**/api/bids/listing/70*', (r) => r.fulfill(json(s.bids)));
  await page.route(/\/api\/bids$/, (r) => { const b = r.request().postDataJSON(); s.placed.push(b); return r.fulfill(json({ id: 9, status: 'WINNING', amount: b.amount })); });
  await page.route('**/api/bids/auto/listing/70', (r) => {
    const { maxAmount } = r.request().postDataJSON();
    s.caps.push(maxAmount);
    if (s.capAnswer) return r.fulfill(json(s.capAnswer, 400));
    s.bids = s.bids.map((b) => (b.status === 'WINNING' ? { ...b, kind: 'AUTO', maxAmount } : b));
    return r.fulfill(json({ id: 1, amount: s.bids[0].amount, maxAmount, status: 'WINNING' }));
  });
  await page.route(/\/api\/notifications\/unread-count/, (r) => r.fulfill(json({ count: s.notes.filter((n) => !n.read).length, unread: s.notes.filter((n) => !n.read).length })));
  await page.route(/\/api\/notifications(\?|$)/, (r) => r.fulfill(json({ items: s.notes, unread: s.notes.filter((n) => !n.read).length })));
  await page.goto(path);
  return s;
}
const cap = (page) => page.getByLabel('Auto-bid maximum cap in US dollars');
const amount = (page) => page.getByLabel('Bid amount in US dollars');
const button = (page) => page.locator('.auction-bid-form > .btn-accent');
const outbid = (id, listing, over = {}) => ({ id, kind: 'AUCTION_OUTBID', title: `You were outbid on Hat ${listing}`, body: 'New top bid: $6.50', refId: listing,
  path: `/item/5?listing=${listing}`, read: false, createdAt: Date.now(), ...over });
const told = (page) => page.locator('.sale-toast').filter({ hasText: 'outbid' });

for (const width of [390, 1440]) {
  test(`the top bidder sets and lowers a cap without a new bid (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const s = await open(page, '/item/5?listing=70', [bid(1, true, 4, 'WINNING')]);
    await expect(button(page)).toHaveText('Set cap');
    await cap(page).fill('4');
    await cap(page).press('Enter');
    await expect(page.locator('#bid-err')).toContainText('must be above your current bid ($4.00)');
    await cap(page).fill('12');
    await button(page).click();
    await expect(page.locator('.auction-panel')).toContainText('Your auto-bid cap · $12.00');
    await expect(button(page)).toHaveText('Change cap');
    await cap(page).fill('9');
    await cap(page).press('Enter');
    await expect(page.locator('.auction-panel')).toContainText('Your auto-bid cap · $9.00');
    await expect(page.locator('.auction-bid')).toHaveText('$4.00');
    expect(s.caps).toEqual([12, 9]);
    expect(s.placed).toEqual([]);
  });
}

test('a cap refused because the lead is gone says so and keeps what was typed', async ({ page }) => {
  const s = await open(page, '/item/5?listing=70', [bid(1, true, 4, 'WINNING')]);
  s.capAnswer = { code: 'NOT_LEADING', message: "You're not the top bidder, so there is no bid to put a cap on. Place a new bid with a cap." };
  await cap(page).fill('12');
  s.bids = [bid(2, false, 5, 'WINNING'), bid(1, true, 4, 'OUTBID')];
  await button(page).click();
  await expect(page.locator('#bid-err')).toContainText("You're not the top bidder");
  await expect(button(page)).toHaveText('Place Bid');
  await expect(cap(page)).toHaveValue('12');
});

test('raising your own bid asks first', async ({ page }) => {
  const s = await open(page, '/item/5?listing=70', [bid(1, true, 7.1, 'WINNING', 12)]);
  await expect(button(page)).toHaveText('Change cap');
  await amount(page).fill('9');
  await expect(button(page)).toHaveText('Raise my bid');
  await button(page).click();
  const ask = page.getByRole('alertdialog', { name: 'Raise your own bid?' });
  await expect(ask).toContainText('You\'re already the top bidder at $7.10');
  await expect(ask).toContainText('Your auto-bid cap of $12.00 already answers other bids');
  await ask.getByRole('button', { name: 'Stay at $7.10' }).click();
  await expect(ask).toHaveCount(0);
  expect(s.placed).toEqual([]);
  await button(page).click();
  await ask.getByRole('button', { name: 'Raise to $9.00' }).click();
  await expect.poll(() => s.placed.map((b) => b.amount)).toEqual([9]);
});

test('outbid while on another page: one message, with the way to the auction', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const s = await open(page, '/help');
  await page.waitForTimeout(700);
  s.notes = [outbid(11, 70)];
  await expect(told(page)).toContainText('You were outbid on Hat 70. New top bid: $6.50');
  await expect(told(page).getByRole('link')).toHaveAttribute('href', '/item/5?listing=70');
  await told(page).locator('.sale-toast-line2').click();
  await expect(told(page)).toHaveCount(0);
  await page.waitForTimeout(900);
  await expect(told(page)).toHaveCount(0);
  // Two at once are one message; one read elsewhere is none.
  s.notes = [outbid(14, 73, { read: true }), outbid(13, 72), outbid(12, 71), ...s.notes];
  await expect(told(page)).toContainText('You were outbid on 2 auctions.');
  await expect(told(page).getByRole('link')).toHaveAttribute('href', '/profile/autobids');
  // Another tab, told already: nothing. (Its first look has none of them.)
  const all = s.notes; s.notes = [];
  await page.reload();
  await page.waitForTimeout(700);
  s.notes = all;
  await page.waitForTimeout(900);
  await expect(told(page)).toHaveCount(0);
});

test('the auction shown on the page tells it itself, also after leaving; another auction is told', async ({ page }) => {
  const s = await open(page, '/item/5?listing=70', [bid(2, false, 6.5, 'WINNING'), bid(1, true, 6, 'OUTBID')]);
  await expect(page.locator('.auction-panel')).toContainText('You were outbid');
  await page.waitForTimeout(700);
  s.notes = [outbid(21, 70)];
  await page.waitForTimeout(900);
  await expect(told(page)).toHaveCount(0);
  s.notes = [outbid(22, 71), ...s.notes];
  await expect(told(page)).toContainText('Hat 71');
});

test('a muted auction notice stays muted', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('sb_mute_kinds', '["AUCTIONS"]'));
  const s = await open(page, '/help');
  await page.waitForTimeout(700);
  s.notes = [outbid(31, 70)];
  await page.waitForTimeout(900);
  await expect(told(page)).toHaveCount(0);
});
