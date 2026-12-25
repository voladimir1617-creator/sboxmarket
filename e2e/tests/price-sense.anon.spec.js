// @ts-check
// A slipped decimal is asked about before it goes live, the front page does not
// hand its big picture to an absurd price, and listing one skin after another.
const { test, expect } = require('@playwright/test');
const { answer, question, questionText } = require('./ask');

const ME = { id: 1, steamId64: '76561202255232729', displayName: 'Me', signedIn: true, sessionEpoch: 0, emailVerified: true,
  email: 'me@example.com', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function signedIn(page) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
  await page.route('**/api/wallet', (r) => r.fulfill(json({ balance: 100 })));
}
const row = (id, name, over = {}) => ({ assetId: id, assetIds: [id], quantity: 1, name, type: 'Hat', iconUrl: null,
  tradable: true, marketable: true, category: 'Hats', rarity: 'Standard', catalogueId: Number(id),
  suggestedPrice: null, steamPrice: null, listedCount: 0, listableQuantity: 1, unlistableReason: null, ...over });

async function sellPage(page, rows) {
  await signedIn(page);
  await page.route('**/api/steam/inventory*', (r) => r.fulfill(json({ items: rows, count: rows.length, assetCount: rows.length, lastSyncedAt: Date.now() })));
  const sent = [];
  await page.route('**/api/steam/list', (r) => { const b = r.request().postDataJSON(); sent.push(b); return r.fulfill(json({ listingId: 9, price: b.price, status: 'ACTIVE' })); });
  await page.route('**/api/steam/list-bulk', (r) => { const b = r.request().postDataJSON(); sent.push(b);
    return r.fulfill(json({ ok: b.assetIds.map((assetId) => ({ assetId, listingId: 1, status: 'ACTIVE' })), failed: [] })); });
  await page.goto('/sell');
  return sent;
}
const pick = async (page, names) => { for (const n of names) {
  await page.getByRole('checkbox', { name: `Select ${n} for bulk listing` }).check({ force: true });
} };

test('one skin: a slipped decimal is asked about once, normal undercutting is not, and he lands back on his items', async ({ page }) => {
  const sent = await sellPage(page, [row('901', 'Alpha Hat', { suggestedPrice: 0.84 }), row('902', 'Beta Hat')]);
  await page.getByRole('button', { name: 'List Alpha Hat for sale' }).click();
  const price = page.getByRole('textbox', { name: 'Asking price' });
  await price.fill('0.08');
  await page.getByRole('button', { name: 'List for Sale' }).click();
  const said = await questionText(page);
  expect(said).toContain('List "Alpha Hat" at $0.08?');
  expect(said).toContain('$0.76 (90%) below the $0.84 it goes for');
  await answer(page, 'Change the price');
  expect(sent).toEqual([]);
  await expect(price).toHaveValue('0.08');
  // It is his to do.
  await page.getByRole('button', { name: 'List for Sale' }).click();
  await answer(page, 'List at $0.08');
  await expect.poll(() => sent.length).toBe(1);
  // Where the next one is listed, not the market.
  await expect(page.getByRole('button', { name: 'List Beta Hat for sale' })).toBeVisible();
  await expect(page).toHaveURL(/\/sell$/);

  await page.getByRole('button', { name: 'List Alpha Hat for sale' }).click();
  await price.fill('0.60');
  await page.getByRole('button', { name: 'List for Sale' }).click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1].price).toBe(0.6);
});

test('the red border goes when the price is corrected', async ({ page }) => {
  await sellPage(page, [row('901', 'Alpha Hat', { suggestedPrice: 5 })]);
  await page.getByRole('button', { name: 'List Alpha Hat for sale' }).click();
  const price = page.getByRole('textbox', { name: 'Asking price' });
  await price.fill('1,700');
  await page.getByRole('button', { name: 'List for Sale' }).click();
  await expect(price).toHaveAttribute('aria-invalid', 'true');
  await price.fill('5');
  await expect(price).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#sell-error-msg')).toHaveCount(0);
});

test('bulk: each skin gets its own suggestion or an empty box, and a slip is named in the question', async ({ page }) => {
  const sent = await sellPage(page, [row('901', 'Alpha Hat', { suggestedPrice: 0.56 }), row('902', 'Beta Hat', { suggestedPrice: 12 }), row('903', 'Gamma Hat')]);
  await pick(page, ['Alpha Hat', 'Beta Hat', 'Gamma Hat']);
  const box = (n) => page.getByRole('textbox', { name: `Price for ${n} in USD` });
  await expect(box('Alpha Hat')).toHaveValue('0.56');
  await expect(box('Beta Hat')).toHaveValue('12.00');
  await expect(box('Gamma Hat')).toHaveValue('');
  await expect(page.getByTestId('bulk-payout')).toContainText('1 has no price and will be left out');
  await box('Beta Hat').fill('1.20');
  await page.locator('.sell-bulk-bar').getByRole('button', { name: 'List 2 items' }).click();
  const said = await questionText(page);
  expect(said).toContain('Beta Hat at $1.20 is $10.80 (90%) below the $12.00 it goes for');
  expect(said).not.toContain('Alpha Hat at');
  await answer(page, 'List 2 items');
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toEqual({ assetIds: ['901', '902'], prices: { 901: 0.56, 902: 1.2 } });
  await expect(page.getByRole('checkbox', { name: 'Select Gamma Hat for bulk listing' })).toBeChecked();
});

test('a double tap on "List 3 items" does not reach the card behind', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  const names = Array.from({ length: 12 }, (_, i) => `Hat ${i + 1}`);
  await sellPage(page, names.map((n, i) => row(String(901 + i), n, { suggestedPrice: 5 })));
  await pick(page, names.slice(0, 3));
  await page.locator('.sell-bulk-bar').getByRole('button', { name: 'List 3 items' }).click();
  const yes = question(page).getByRole('button', { name: 'List 3 items' });
  const b = await yes.boundingBox();
  if (!b) throw new Error('no button');
  const x = b.x + b.width / 2, y = b.y + b.height / 2;
  // There has to be a card under the button for this to say anything.
  expect(await page.evaluate(([px, py]) => [...document.querySelectorAll('.inventory-item')].some((c) => {
    const r = c.getBoundingClientRect();
    return px > r.left && px < r.right && py > r.top && py < r.bottom;
  }), [x, y])).toBe(true);
  await page.mouse.dblclick(x, y, { delay: 20 });
  await expect(page.getByText('Listed 3 items at your prices.').first()).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Asking price' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'List Hat 12 for sale' })).toBeVisible();
});

test('My Stall: editing $15.00 to $1.50 asks first; a small cut does not', async ({ page }) => {
  await signedIn(page);
  const item = { id: 5, name: 'Red Hat', category: 'Hats', lowestPrice: '15.00', steamPrice: null };
  const mine = { id: 9, price: '15.00', status: 'ACTIVE', listingType: 'BUY_NOW', sellerUserId: 1, listedAt: Date.now(), item };
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([mine])));
  await page.route('**/api/listings/item/5*', (r) => r.fulfill(json([mine, { ...mine, id: 10, price: '16.34', sellerUserId: 2 }])));
  const saved = [];
  await page.route('**/api/listings/9/stall', (r) => { saved.push(r.request().postDataJSON().price); return r.fulfill(json({ id: 9 })); });
  await page.goto('/me/stall');
  const edit = async (v) => {
    await page.getByRole('button', { name: /^Edit/ }).first().click();
    await page.getByRole('textbox', { name: 'Price in US dollars' }).fill(v);
    await page.keyboard.press('Enter');
  };
  await edit('1.50');
  expect(await questionText(page)).toContain('Change "Red Hat" to $1.50? That is $14.84 (91%) below the $16.34 it goes for');
  await answer(page, 'Change the price');
  expect(saved).toEqual([]);
  await page.getByRole('textbox', { name: 'Price in US dollars' }).press('Enter');
  await answer(page, 'Change to $1.50');
  await expect.poll(() => saved).toEqual([1.5]);
  await edit('13.90');
  await expect.poll(() => saved).toEqual([1.5, 13.9]);
});

test('My Stall: a bulk cut that halves prices asks and names them; 5% off does not', async ({ page }) => {
  await signedIn(page);
  await page.route('**/api/listings/my-stall', (r) => r.fulfill(json([{ id: 9, price: '15.00', status: 'ACTIVE', listingType: 'BUY_NOW',
    sellerUserId: 1, listedAt: Date.now(), item: { id: 5, name: 'Red Hat', category: 'Hats', lowestPrice: '15.00', steamPrice: '20.00' } }])));
  const sent = [];
  await page.route('**/api/listings/my-stall/bulk-adjust', (r) => { sent.push(r.request().postDataJSON().percent); return r.fulfill(json({ touched: 1, skipped: 0 })); });
  await page.goto('/me/stall');
  const adjust = async (v) => {
    await page.getByRole('button', { name: /Bulk price adjust/ }).click();
    await page.getByRole('textbox', { name: 'Bulk adjust percent' }).fill(v);
    await page.getByRole('button', { name: `${v}% to 1` }).click();
  };
  await adjust('-50');
  expect(await questionText(page)).toContain('Red Hat at $7.50 is $7.50 (50%) below the $15.00 it goes for');
  await answer(page, 'Take 50% off');
  await expect.poll(() => sent).toEqual([-50]);
  await adjust('-5');
  await expect.poll(() => sent).toEqual([-50, -5]);
});

for (const path of ['/offers', '/profile/offers']) {
  test(`accepting an offer far below what the item goes for asks first: ${path}`, async ({ page }) => {
    await signedIn(page);
    await page.route('**/api/offers/incoming*', (r) => r.fulfill(json([{ id: 41, listingId: 9, itemId: 5, itemName: 'Red Hat', sellerUserId: 1,
      amount: '1.50', askingPrice: '15.00', status: 'PENDING', author: 'BUYER', buyerName: 'Bob', createdAt: Date.now() }])));
    await page.route('**/api/offers/outgoing*', (r) => r.fulfill(json([])));
    let accepted = 0;
    await page.route('**/api/offers/41/accept', (r) => { accepted++; return r.fulfill(json({ finalPrice: 1.5 })); });
    await page.goto(path);
    await page.locator('.buy-btn', { hasText: 'Accept' }).click();
    expect(await questionText(page)).toContain('Sell "Red Hat" for $1.50? That is $13.50 (90%) below the $15.00 it goes for');
    expect(accepted).toBe(0);
    await answer(page, 'Sell for $1.50');
    await expect.poll(() => accepted).toBe(1);
  });
}

test('the front page asks the server for its picks, and an absurd price is not first while it waits', async ({ page }) => {
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json({ signedIn: false })));
  const l = (id, name, price, steamPrice) => ({ id, price, status: 'ACTIVE', listingType: 'BUY_NOW', sellerUserId: 7, listedAt: Date.now(),
    item: { id, name, category: 'Hats', rarity: 'Standard', steamPrice, lowestPrice: price } });
  const rows = [l(1, 'Safety Glasses', 76, 0.8), l(2, 'Wizard Hat', 9, 10), l(3, 'Red Hat', 5, 6)];
  let picks = '';
  await page.route('**/api/listings?**', (r) => {
    if (!r.request().url().includes('limit=8')) return r.fulfill(json(rows));
    picks = r.request().url();
    return r.fulfill(json({}, 500));
  });
  await page.goto('/');
  await expect(page.locator('.csfloat-home-hero-feature-name').first()).toHaveText('Wizard Hat', { timeout: 20_000 });
  expect(picks).toContain('showcase=true');
  await expect(page.locator('.csfloat-home-preview .grid-card')).toHaveCount(3);
  await expect(page.locator('.csfloat-home-preview .grid-card').last()).toContainText('Safety Glasses');
});
