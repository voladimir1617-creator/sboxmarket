// @ts-check
// Text that was being sent when the page went away is still there afterwards.
// Every answer is given here, so nothing on the test server changes.
const { test, expect } = require('@playwright/test');

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ME = 3, OTHER = 9, TEXT = 'Two lines I typed with care';
const item = { id: 5, name: 'Red Hat', category: 'Hats', rarity: 'Standard', lowestPrice: 20, isListed: true, supply: 1 };
const listing = (seller) => ({ id: 70, status: 'ACTIVE', listingType: 'BUY_NOW', price: 20, sellerUserId: seller, sellerName: 'eve', listedAt: Date.now(), item });
const review = { id: 501, rating: 4, comment: 'Smooth trade', fromUserId: 8, fromDisplayName: 'Abe', toUserId: ME, tradeId: 77, createdAt: Date.now() - 3600e3, helpfulCount: 0, sellerReply: null };
const trade = (more = {}) => ({ id: 91, listingId: 70, itemId: 5, itemName: 'Red Hat', buyerUserId: ME, sellerUserId: OTHER, price: 50, feeAmount: 1,
  state: 'PENDING_BUYER_CONFIRM', createdAt: Date.now(), updatedAt: Date.now(), settledAt: Date.now(), unreadCount: 0, lastMessage: null, counterpartyName: 'dave', ...more });

/** Signed in, with every write held unanswered until `s.answer` is set. */
async function open(page, url, { stall = ME, row = trade() } = {}) {
  const s = { answer: null, sent: 0 };
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => {
    if (r.request().method() === 'GET') return r.fulfill(json({}));
    if (/heartbeat|client-error|\/view/.test(r.request().url())) return r.fulfill(json({}));
    s.sent++;
    return s.answer ? r.fulfill(s.answer) : undefined;
  });
  const get = (re, body) => page.route(re, (r) => (r.request().method() === 'GET' ? r.fulfill(json(body)) : r.fallback()));
  await get('**/api/auth/steam/me', { id: ME, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' });
  await get('**/api/wallet', { id: 1, balance: 100, currency: 'USD' });
  await get(/\/api\/listings\/stall\/\d+(\?.*)?$/, { seller: { id: stall, displayName: stall === ME ? 'carol' : 'dave', stallBio: 'Hello' }, listings: [], count: 0, rating: { count: 0 } });
  await get(/\/api\/reviews\/user\/\d+(\?.*)?$/, [review]);
  await get('**/api/reviews/user/3/summary', { count: 1, average: 4, histogram: [0, 1, 0, 0, 0] });
  await get(/\/api\/reviews\/(mine|given|authored)[^/]*$/, []);
  await get('**/api/items/5', item);
  await get('**/api/listings/item/5*', [listing(OTHER)]);
  await get('**/api/listings/report-reasons', ['Scam attempt', 'Other']);
  await get(/\/api\/listings\/my-stall(\?.*)?$/, [listing(ME)]);
  await get(/\/api\/trades(\?.*)?$/, [row]);
  await get(/\/api\/trades\/91\/messages/, []);
  await page.goto(url);
  return s;
}
const btn = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' });
const row = (page) => page.locator('#trade-91');

// reach: opens the form. box: the field. send: the button. shown: the form is open again by itself.
const FORMS = {
  'a reply to a review on your stall': { url: '/stall/3', stall: ME, shown: true,
    reach: (p) => btn(p, "Reply to Abe's review").click(), box: (p) => p.getByLabel('Public reply to this review'), send: 'Post reply' },
  'a report of a review': { url: '/stall/9', stall: OTHER, shown: true,
    reach: (p) => btn(p, 'Report review by Abe').click(), box: (p) => p.getByRole('textbox', { name: 'Report this review' }), send: 'File report' },
  'the stall bio': { url: '/stall/3', stall: ME, shown: true,
    reach: (p) => btn(p, /Edit/).first().click(), box: (p) => p.locator('textarea').first(), send: /^Save/ },
  'a message about a seller': { url: '/stall/9', stall: OTHER, shown: true,
    reach: (p) => btn(p, /Contact/).first().click(), box: (p) => p.getByLabel('Message to support about this seller'), send: 'Send' },
  'a report of a seller': { url: '/stall/9', stall: OTHER, shown: true,
    reach: (p) => p.locator('.stall-actions').getByRole('button', { name: /Report/ }).click(), box: (p) => p.getByLabel(/Describe the incident/), send: /File report|Submit report/ },
  'a trade chat message': { url: '/profile/trades',
    reach: (p) => row(p).getByRole('button', { name: /^Chat about/ }).click(), box: (p) => p.getByLabel('Message to your trade partner'), send: 'Send' },
  'a dispute': { url: '/profile/trades',
    reach: (p) => row(p).getByRole('button', { name: /Dispute/ }).click(), box: (p) => p.getByLabel('Report details (optional)'), send: 'File dispute' },
  'a refund request': { url: '/profile/trades', row: trade({ state: 'VERIFIED' }),
    reach: (p) => row(p).getByRole('button', { name: /refund/i }).click(), box: (p) => p.getByLabel('Refund / dispute reason'), send: 'Submit request' },
  'a review written from Trades': { url: '/profile/trades', row: trade({ state: 'VERIFIED' }),
    reach: (p) => row(p).getByRole('button', { name: /review/i }).click(), box: (p) => p.getByLabel(/Optional review text/), send: /Submit|Post/ },
  'a listing edit': { url: '/me/stall', shown: true,
    reach: (p) => p.locator('.stall-row').getByRole('button', { name: /edit/i }).first().click(), box: (p) => p.getByLabel('Listing description (max 500 characters)'), send: /^Save/ },
};
for (const [what, f] of Object.entries(FORMS)) {
  test(`${what} survives a reload while it is being sent`, async ({ page }) => {
    const s = await open(page, f.url, f);
    await f.reach(page);
    await f.box(page).fill(TEXT);
    await btn(page, f.send).last().click();
    await expect.poll(() => s.sent).toBeGreaterThan(0);
    await page.reload();
    if (!f.shown) await f.reach(page);
    await expect(f.box(page)).toHaveValue(TEXT, { timeout: 20_000 });
  });
}

test('a message that was sent is not kept, and one given up is not brought back', async ({ page }) => {
  const f = FORMS['a trade chat message'], d = FORMS['a dispute'];
  const s = await open(page, f.url);
  s.answer = json({ id: 1, body: TEXT });
  await f.reach(page);
  await f.box(page).fill(TEXT);
  await btn(page, 'Send').click();
  await expect(f.box(page)).toHaveValue('');
  s.answer = json({ code: 'BUSY', error: 'Not now' }, 400);
  await d.reach(page);
  await d.box(page).fill(TEXT);
  await btn(page, 'File dispute').click();
  await expect(page.getByText('Not now')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.reload();
  await f.reach(page);
  await expect(f.box(page)).toHaveValue('');
  await d.reach(page);
  await expect(d.box(page)).toHaveValue('');
});

test('text kept by one account is not shown to the next one', async ({ page }) => {
  await page.addInitScript(([t]) => sessionStorage.setItem('sb_chat_unsent', JSON.stringify({ id: 91, uid: 8, text: t })), [TEXT]);
  const f = FORMS['a trade chat message'];
  await open(page, f.url);
  await f.reach(page);
  await expect(f.box(page)).toHaveValue('');
});
