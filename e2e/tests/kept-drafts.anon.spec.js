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

const ticket = { id: 40, subject: 'Old question', category: 'OTHER', status: 'OPEN', createdAt: Date.now(), updatedAt: Date.now() };

/** Signed in, with every write held unanswered until `s.answer` is set. */
async function open(page, url, { stall = ME, row = trade() } = {}) {
  const s = { answer: null, sent: 0, later: null, words: 0 };
  await page.addInitScript(() => { try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {} });
  await page.route('**/api/**', (r) => {
    if (r.request().method() === 'GET') return r.fulfill(json({}));
    // Not the form's own: signing in sends the kept cart, watchlist and searches.
    if (/heartbeat|client-error|\/view|\/bulk$/.test(r.request().url())) return r.fulfill(json({}));
    // The page asking what became of a request whose answer it never got.
    if (r.request().headers()['x-request-check']) return s.later ? r.fulfill(s.later) : r.abort('failed');
    if (/\/(support\/.+|messages|dispute|report)$/.test(r.request().url())) s.words++;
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
  await get('**/api/support/tickets', [ticket]);
  await get('**/api/support/tickets/40', { ticket, messages: [] });
  await page.goto(url);
  return s;
}
const btn = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' });
const row = (page) => page.locator('#trade-91');
// A trade's row with everything under Details open.
const opened = async (page) => {
  const more = row(page).getByRole('button', { name: /^Details of/ });
  await more.waitFor();
  if (await more.getAttribute('aria-expanded') === 'false') await more.click();
  return row(page);
};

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
  'a report of a listing': { url: '/item/5', stall: OTHER, shown: true,
    reach: (p) => p.getByRole('button', { name: /^Report/ }).first().click(), box: (p) => p.getByLabel('Optional moderator note'), send: 'Submit report' },
  'a trade chat message': { url: '/profile/trades',
    reach: async (p) => (await opened(p)).getByRole('button', { name: /^Chat about/ }).click(), box: (p) => p.getByLabel('Message to your trade partner'), send: 'Send' },
  'a dispute': { url: '/profile/trades',
    reach: async (p) => { await row(p).getByRole('button', { name: /Dispute/ }).click(); await p.getByLabel('Dispute reason').selectOption('Other'); }, box: (p) => p.getByLabel('Report details (optional)'), send: 'File dispute' },
  'a refund request': { url: '/profile/trades', row: trade({ state: 'VERIFIED' }),
    reach: async (p) => (await opened(p)).getByRole('button', { name: /refund/i }).click(), box: (p) => p.getByLabel('Refund / dispute reason'), send: 'Submit request' },
  'a review written from Trades': { url: '/profile/trades', row: trade({ state: 'VERIFIED' }),
    reach: async (p) => { await (await opened(p)).getByRole('button', { name: /review/i }).click(); await p.getByRole('radio', { name: '4 stars' }).click(); }, box: (p) => p.getByLabel(/Optional review text/), send: /Submit|Post/ },
  'a report of a trade partner': { url: '/profile/trades', shown: true,
    reach: async (p) => (await opened(p)).getByRole('button', { name: /^Report dave/ }).click(), box: (p) => p.getByLabel('Report context (what happened)'), send: 'File report' },
  'a new support ticket': { url: '/support', shown: true,
    reach: async (p) => { await btn(p, '+ New Ticket').click(); await p.getByLabel('Ticket subject').fill('Help'); }, box: (p) => p.getByLabel('Ticket message body'), send: 'Submit Ticket' },
  'a reply to support': { url: '/support', shown: true,
    reach: (p) => p.getByRole('button', { name: /^Open ticket #40/ }).click(), box: (p) => p.getByLabel('Reply to support'), send: 'Send' },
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
  await page.getByRole('dialog').getByRole('button', { name: 'Keep trade as it is' }).click();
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

// Tickets, reports, messages and disputes: the site finds out what became of
// one whose answer never came, and says "was sent. No need to send it again."
const ASKED = Object.entries(FORMS).filter(([what]) => !/written from|listing edit|bio|reply to a review/.test(what));
const lost = async (page, f, s) => {
  await f.reach(page);
  await f.box(page).fill(TEXT);
  await btn(page, f.send).last().click();
  await expect.poll(() => s.words).toBe(1);
};
const unsent = (page) => page.evaluate(() => Object.keys(sessionStorage).filter(k => /_unsent$/.test(k)));
/** The form, opened by hand if it is not open, holds nothing of what was typed. */
const emptyForm = async (page, f) => {
  await expect(page.getByText('No need to send it again').first()).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => unsent(page)).toEqual([]);
  await expect.poll(async () => ((await f.box(page).count()) ? f.box(page).inputValue() : '')).not.toContain(TEXT);
};
for (const [what, f] of ASKED) {
  test(`${what} that turned out to be sent is not offered again`, async ({ page }) => {
    const s = await open(page, f.url, f);
    await lost(page, f, s);
    s.later = json({ id: 7 });
    // Told on another page, before the form is seen again.
    await page.goto('/market');
    await emptyForm(page, f);
    await page.goto(f.url);
    await expect(page.locator('.user-chip')).toBeVisible();
    await page.waitForTimeout(1000);
    if (!(await f.box(page).count())) await f.reach(page);
    await expect(f.box(page)).not.toHaveValue(new RegExp(TEXT));
    expect(s.words).toBe(1);
  });
  test(`${what} open again when it turns out to be sent lets go of it`, async ({ page }) => {
    const s = await open(page, f.url, f);
    await lost(page, f, s);
    await page.reload();
    if (!f.shown) await f.reach(page);
    await expect(f.box(page)).toHaveValue(TEXT, { timeout: 20_000 });
    s.later = json({ id: 7 });
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await emptyForm(page, f);
  });
  test(`${what} that really failed stays`, async ({ page }) => {
    const s = await open(page, f.url, f);
    await lost(page, f, s);
    s.later = { ...json({ code: 'REQUEST_NOT_RECEIVED', error: 'Not received' }, 409), headers: { 'X-Request-Answer': '1' } };
    await page.goto('/market');
    await expect(page.getByText('did not go through').first()).toBeVisible({ timeout: 20_000 });
    await page.goto(f.url);
    if (!f.shown) await f.reach(page);
    await expect(f.box(page)).toHaveValue(TEXT, { timeout: 20_000 });
  });
}

test('told in another tab, the tab that kept the text lets go of it too', async ({ page, context }) => {
  const f = FORMS['a message about a seller'];
  const s = await open(page, f.url, f);
  await lost(page, f, s);
  await page.reload();
  await expect(f.box(page)).toHaveValue(TEXT, { timeout: 20_000 });
  // In the background now, so it is the other tab that is told.
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' }));
  const other = await context.newPage();
  const s2 = await open(other, '/market');
  s2.later = json({ id: 7 });
  await other.bringToFront();
  await other.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(other.getByText('No need to send it again').first()).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => unsent(page)).toEqual([]);
  await expect(f.box(page)).toHaveCount(0);
});

test('a reply to support that lands after the page was left is not typed in again', async ({ page }) => {
  const f = FORMS['a reply to support'];
  await open(page, f.url);
  let hold;
  await page.route('**/api/support/tickets/40/reply', (r) => { hold = r; });
  await f.reach(page);
  await f.box(page).fill(TEXT);
  await btn(page, 'Send').click();
  await expect.poll(() => !!hold).toBe(true);
  await page.evaluate(() => { history.pushState({}, '', '/market'); dispatchEvent(new PopStateEvent('popstate')); });
  await expect(f.box(page)).toHaveCount(0);
  await hold.fulfill(json({ id: 8, body: TEXT }));
  await expect.poll(() => unsent(page)).toEqual([]);
});

test('text that was saved does not reopen, though the server stored its spaces differently', async ({ page }) => {
  const typed = '  Fast   trades <b>only</b>  ', stored = 'Fast trades only';
  await page.addInitScript(([text]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    sessionStorage.setItem('sb_stall_bio_unsent', JSON.stringify({ seller: 3, text: `${text}\n\n\n\n${text}` }));
    sessionStorage.setItem('sb_review_reply_unsent', JSON.stringify({ reviewId: 501, text }));
    sessionStorage.setItem('sb_listing_edit_unsent', JSON.stringify({ id: 70, price: '20', desc: text, pct: '' }));
  }, [typed]);
  const get = (re, body) => page.route(re, (r) => (r.request().method() === 'GET' ? r.fulfill(json(body)) : r.fallback()));
  await open(page, '/market');
  await get(/\/api\/listings\/stall\/\d+(\?.*)?$/, { seller: { id: ME, displayName: 'carol', stallBio: `${stored}\n\n${stored}` }, listings: [], count: 0, rating: { count: 0 } });
  await get(/\/api\/reviews\/user\/\d+(\?.*)?$/, [{ ...review, sellerReply: stored }]);
  await get(/\/api\/listings\/my-stall(\?.*)?$/, [{ ...listing(ME), description: stored }]);
  await page.goto('/stall/3');
  await expect(page.getByText('Smooth trade')).toBeVisible();
  await expect.poll(() => unsent(page)).toEqual(['sb_listing_edit_unsent']);
  await expect(page.locator('main textarea, .stall-bio textarea')).toHaveCount(0);
  await page.goto('/me/stall');
  await expect(page.locator('.stall-row').first()).toBeVisible();
  await expect.poll(() => unsent(page)).toEqual([]);
  await expect(FORMS['a listing edit'].box(page)).toHaveCount(0);
});

test('a message closed while it was being sent does not come back when it fails', async ({ page }) => {
  const f = FORMS['a message about a seller'];
  await open(page, f.url, f);
  let hold;
  await page.route('**/api/support/tickets', (r) => (r.request().method() === 'POST' ? void (hold = r) : r.fallback()));
  await f.reach(page);
  await f.box(page).fill(TEXT);
  await btn(page, 'Send').click();
  await expect.poll(() => !!hold).toBe(true);
  await btn(page, /Contact/).first().click();
  await expect(f.box(page)).toHaveCount(0);
  await hold.fulfill(json({ code: 'BUSY', error: 'Not now' }, 400));
  await expect(page.getByText('Not now').first()).toBeVisible();
  await page.reload();
  await expect(btn(page, /Contact/).first()).toBeVisible();
  await page.waitForTimeout(800);
  await expect(f.box(page)).toHaveCount(0);
});

test('a dispute being filed stays open, and says so when it is refused', async ({ page }) => {
  const f = FORMS['a dispute'];
  await open(page, f.url, f);
  let hold;
  await page.route('**/api/trades/91/dispute', (r) => { hold = r; });
  await f.reach(page);
  await f.box(page).fill(TEXT);
  await btn(page, f.send).click();
  await expect.poll(() => !!hold).toBe(true);
  await page.keyboard.press('Escape');
  await page.mouse.click(5, 5);
  await expect(f.box(page)).toBeVisible();
  await hold.fulfill(json({ code: 'TOO_EARLY', error: 'Too early to dispute' }, 400));
  await expect(page.getByRole('alert').filter({ hasText: 'Too early to dispute' })).toBeVisible();
  await expect(f.box(page)).toHaveValue(TEXT);
  await page.keyboard.press('Escape');
  await expect(f.box(page)).toHaveCount(0);
});

test('closing the refund box gives the keyboard back to its button', async ({ page }) => {
  const f = FORMS['a refund request'];
  await open(page, f.url, f);
  const opener = (await opened(page)).getByRole('button', { name: /refund/i });
  for (const close of [() => page.keyboard.press('Escape'), () => page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()]) {
    await opener.focus();
    await page.keyboard.press('Enter');
    await expect(f.box(page)).toBeFocused();
    await close();
    await expect(f.box(page)).toHaveCount(0);
    await expect(opener).toBeFocused();
  }
});
