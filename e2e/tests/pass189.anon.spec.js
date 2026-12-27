// @ts-check
const { test, expect } = require('@playwright/test');

// Defect pass 189.

const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const slow = (body, ms = 800) => (r) => new Promise((ok) => setTimeout(ok, ms)).then(() => r.fulfill(json(body)));

async function signedIn(page) {
  await page.addInitScript(() => { window.confirm = () => true; });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}
async function asAdmin(page) {
  await signedIn(page);
  await page.route('**/api/admin/check', (r) => r.fulfill(json({ admin: true })));
}


// Pass 189: a stall Helpful vote survives the star filter, a Support reply
// that lands after "← Tickets" leaves the list on screen, a loadout created
// after leaving the Loadout Lab no longer drags the page back to it, and
// posting a stall review keeps keyboard focus on the page.

const JAR = process.env.JAR || process.env.E2E_BASE_URL || 'http://localhost:8082';
// Local runs serve the static copy under test from STATIC; in CI the jar serves its own.
const STATIC = process.env.STATIC || '';

// Real jar for reads; every write is stubbed so no server data changes.
async function useJar(page) {
  await page.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route(`${JAR}/**`, async (r) => {
    const req = r.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith('/api/')) {
      if (!STATIC) return r.fallback();
      try { return await r.fulfill({ response: await r.fetch({ url: STATIC + u.pathname + u.search }) }); } catch (_) { return; }
    }
    if (req.method() !== 'GET') return r.fulfill(json({}));
    return r.fallback();
  });
}

const NOW = Date.now();
const REVIEWS = Array.from({ length: 12 }, (_, i) => ({
  id: 9100 + i, rating: i === 0 ? 5 : (i % 2 ? 4 : 5), comment: 'Review ' + i,
  fromDisplayName: 'buyer' + i, createdAt: NOW - (i + 1) * 3_600_000, helpfulCount: 2, viewerHasVoted: false,
}));

test.describe('pass189 · stall review Helpful votes (real jar)', () => {
  test('a Helpful vote stays after the star filter hides and shows the review', async ({ page }) => {
    await useJar(page);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
    await page.route(`${JAR}/api/reviews/user/2`, (r) => r.fulfill(json(REVIEWS)));
    await page.route(`${JAR}/api/reviews/9100/helpful`, (r) => r.fulfill(json({ helpfulCount: 3, viewerHasVoted: true })));
    await page.goto(`${JAR}/stall/2`);
    const vote = page.getByRole('button', { name: /^Helpful · \d+ · review by buyer0$/ });
    await vote.scrollIntoViewIfNeeded({ timeout: 20_000 });
    await vote.click();
    await expect(vote).toHaveAttribute('aria-pressed', 'true');
    await expect(vote).toHaveAccessibleName('Helpful · 3 · review by buyer0');
    await page.getByRole('button', { name: 'Show 4-star reviews' }).click();
    await expect(vote).toHaveCount(0);
    await page.getByRole('button', { name: 'Show all reviews' }).click();
    await expect(vote).toHaveAttribute('aria-pressed', 'true');
    await expect(vote).toHaveAccessibleName('Helpful · 3 · review by buyer0');
  });
});

const TICKETS = [
  { id: 41, subject: 'Trade stuck', category: 'TRADE', status: 'WAITING_USER', updatedAt: NOW - 60_000, createdAt: NOW - 3_600_000 },
  { id: 42, subject: 'Wallet question', category: 'PAYMENT', status: 'WAITING_STAFF', updatedAt: NOW - 120_000, createdAt: NOW - 7_200_000 },
];
const THREAD = { ticket: TICKETS[0], messages: [{ id: 1, author: 'USER', authorName: 'PixelPusher', body: 'My trade is stuck.', createdAt: NOW - 3_600_000 }, { id: 2, author: 'STAFF', authorName: 'Staff', body: 'Which trade?', createdAt: NOW - 60_000 }] };

test.describe('pass189 · Support thread after leaving it (real jar)', () => {
  test('a reply that answers after "← Tickets" does not reopen the thread', async ({ page }) => {
    await useJar(page);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
    let sent = false;
    await page.route(`${JAR}/api/support/tickets`, (r) => r.fulfill(json(sent ? [{ ...TICKETS[0], status: 'WAITING_STAFF' }, TICKETS[1]] : TICKETS)));
    await page.route(`${JAR}/api/support/tickets/41`, (r) => r.fulfill(json(THREAD)));
    let release;
    const held = new Promise((ok) => { release = ok; });
    await page.route(`${JAR}/api/support/tickets/41/reply`, async (r) => { await held; sent = true; await r.fulfill(json({ ok: true })); });
    await page.goto(`${JAR}/support`);
    await page.getByRole('button', { name: /^Open ticket #41 / }).click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'Reply to support' }).fill('Trade #77');
    await page.getByRole('button', { name: 'Send' }).click();
    await page.getByRole('button', { name: '← Tickets' }).click();
    await expect(page.getByRole('button', { name: /^Open ticket #41 / })).toBeVisible();
    release();
    // The list re-reads once the reply lands: ticket #41 now waits on staff.
    await expect(page.getByRole('button', { name: 'Open ticket #41 — Trade stuck (Waiting staff)' })).toBeVisible();
    await expect(page.getByRole('log', { name: 'Messages in ticket #41' })).toHaveCount(0);
  });
});

test.describe('pass189 · Loadout create after leaving the page (real jar)', () => {
  test('a loadout created after going to Market does not pull the page back to it', async ({ page }) => {
    await useJar(page);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
    let release;
    const held = new Promise((ok) => { release = ok; });
    await page.route(`${JAR}/api/loadouts`, async (r) => {
      if (r.request().method() !== 'POST') return r.fallback();
      await held;
      await r.fulfill(json({ id: 987654, name: 'Night Shift', visibility: 'PUBLIC' }));
    });
    await page.goto(`${JAR}/loadout?view=mine`);
    await page.getByRole('button', { name: '+ Create' }).click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'New loadout name' }).fill('Night Shift');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.getByRole('navigation').getByRole('link', { name: 'Market', exact: true }).first().click();
    await expect(page).toHaveURL(/\/market$/);
    release();
    await expect(page.getByText(/Created loadout "Night Shift"/).first()).toBeVisible();
    await expect(page).toHaveURL(/\/market$/);
  });
});

test.describe('pass189 · stall review form keyboard focus (real jar)', () => {
  test('Submit review keeps keyboard focus on the page, not <body>', async ({ page }) => {
    await useJar(page);
    await page.request.get(`${JAR}/api/auth/steam/dev-login?userId=3&next=/`);
    let posted = false;
    await page.route(`${JAR}/api/reviews/eligible/2`, (r) => r.fulfill(json([{ tradeId: 5501, itemName: 'Wizard Hat', price: 3.5, settledAt: NOW - 86_400_000, reviewed: posted }])));
    await page.route(`${JAR}/api/reviews/user/2`, (r) => r.fulfill(json(posted ? REVIEWS.slice(0, 4) : REVIEWS.slice(0, 3))));
    await page.route(`${JAR}/api/reviews`, (r) => {
      if (r.request().method() !== 'POST') return r.fallback();
      posted = true;
      return r.fulfill(json({ id: 9200, rating: 5 }));
    });
    await page.goto(`${JAR}/stall/2`);
    await page.getByRole('button', { name: 'Write review' }).click({ timeout: 20_000 });
    await page.getByRole('textbox', { name: 'Review comment (optional)' }).fill('Quick and friendly.');
    await page.getByRole('button', { name: '5 stars' }).click();
    await page.getByRole('button', { name: 'Submit review' }).press('Enter');
    await expect(page.getByText('Reviewed', { exact: true })).toBeVisible();
    await expect(page.getByText(/Review posted for @AtlasTrades/).first()).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.activeElement && document.activeElement !== document.body && document.activeElement.isConnected)).toBe(true);
  });
});
