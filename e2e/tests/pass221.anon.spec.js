// @ts-check
const { test, expect } = require('@playwright/test');
const ME = { id: 3, displayName: 'carol', role: 'USER', signedIn: true, sessionEpoch: 0, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
// Every API call is stubbed: nothing reaches a server, so no data changes.
async function signedIn(page) {
  await page.addInitScript(() => {
    window.confirm = () => true;
    try { localStorage.setItem('sb_cookie_consent', 'all'); } catch (_) {}
  });
  await page.route('**/api/**', (r) => r.fulfill(json({})));
  await page.route('**/api/auth/steam/me', (r) => r.fulfill(json(ME)));
}

// Defect pass 221: Loadout Lab's Generate and Create toasts, its tabs and
// Alt+arrow, and the item page's price-history range buttons.

const SLOTS = ['Hats', 'Jackets', 'Shirts', 'Pants', 'Gloves', 'Boots', 'Accessories', 'Wild'];
const slotRow = (slot, i, filled) => ({ id: i + 1, loadoutId: 77, slot, locked: false, snapshotPrice: filled ? 1 : 0, currentPrice: filled ? 1 : null,
  itemId: filled ? 100 + i : null, itemName: filled ? `${slot} item` : null, itemEmoji: filled ? 'x' : null });
const view = (filledSlots) => ({
  loadout: { id: 77, name: 'Night set', ownerUserId: ME.id, ownerName: ME.displayName, visibility: 'PUBLIC', favorites: 0, totalValue: 0 },
  slots: SLOTS.map((s, i) => slotRow(s, i, filledSlots.includes(s))), favorited: false, currentTotal: 0,
});

test.describe('pass221 · Loadout Lab (stubbed)', () => {
  test('Generate on a low budget says which items it took out, and offers no unlock when nothing is locked', async ({ page }) => {
    let generated = false;
    await signedIn(page);
    await page.route('**/api/loadouts/mine', (r) => r.fulfill(json([])));
    // Full before; a $1 budget keeps the hat and empties every other slot.
    await page.route('**/api/loadouts/77', (r) => r.fulfill(json(view(generated ? ['Hats'] : SLOTS))));
    await page.route('**/api/loadouts/77/generate', (r) => { generated = true; return r.fulfill(json({ ok: true })); });
    await page.goto('/loadout/77');
    await page.getByRole('textbox', { name: 'Max budget for Generate' }).fill('1');
    await page.getByRole('button', { name: 'Generate' }).click();
    const toast = page.locator('#sb-toast-host').getByText(/filled no new slots/);
    await expect(toast).toBeVisible();
    // Seven items the user had are gone; the toast names them.
    await expect(toast).toContainText(/removed the Jackets, Shirts, Pants, Gloves, Boots, Accessories, Wild items to stay within the budget/);
    await expect(toast).not.toContainText(/unlock/);
  });

  test('Create says how to fill the new loadout without sending the user to a wishlist', async ({ page }) => {
    await signedIn(page);
    await page.route('**/api/loadouts/mine', (r) => r.fulfill(json([])));
    await page.route('**/api/loadouts', (r) => (r.request().method() === 'POST' ? r.fulfill(json({ id: 77, name: 'Night set' })) : r.fallback()));
    await page.route('**/api/loadouts/77', (r) => r.fulfill(json(view([]))));
    await page.goto('/loadout?view=mine');
    await page.getByRole('button', { name: '+ Create' }).click();
    await page.getByRole('textbox', { name: 'New loadout name' }).fill('Night set');
    await page.keyboard.press('Enter');
    const toast = page.locator('#sb-toast-host').getByText(/Created loadout "Night set"/);
    await expect(toast).toBeVisible();
    // The slot picker lists the whole catalogue; there is no wishlist to pin from.
    await expect(toast).not.toContainText(/wishlist/);
  });

  test('Alt+arrow on a section tab is left to the browser', async ({ page }) => {
    await signedIn(page);
    await page.route('**/api/loadouts/discover**', (r) => r.fulfill(json([])));
    await page.goto('/loadout');
    const discover = page.getByRole('tab', { name: 'Discover' });
    await discover.focus();
    await page.evaluate(() => {
      // @ts-ignore
      window.__blocked = [];
      // @ts-ignore
      addEventListener('keydown', (e) => { if (e.defaultPrevented) window.__blocked.push(e.key); });
    });
    await page.keyboard.press('Alt+ArrowLeft');
    await page.keyboard.press('Alt+ArrowRight');
    // Back and Forward are not swallowed, and the tab does not move instead.
    // @ts-ignore
    expect(await page.evaluate(() => window.__blocked)).toEqual([]);
    await expect(discover).toHaveAttribute('aria-selected', 'true');
    // Plain arrows still move between tabs.
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'My Loadouts' })).toHaveAttribute('aria-selected', 'true');
  });
});

test.describe('pass221 · item price history (stubbed)', () => {
  test('a range turned off because history is short does not claim there is too little to chart', async ({ page }) => {
    const DAY = 86_400_000, now = Date.now();
    // Twenty days of sales: plenty to draw, but 3M and 1Y would show what ALL shows.
    const hist = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, price: 0.5 + i / 100, volume: 1, recordedAt: now - (19 - i) * DAY, dayLabel: 'D' + i }));
    await signedIn(page);
    await page.route('**/api/items/1', (r) => r.fulfill(json({ id: 1, name: 'Short Parted Hair', category: 'Hats', rarity: 'Standard', iconEmoji: 'H',
      accentColor: '#7a8b9c', supply: 3, totalSold: 20, lowestPrice: 0.54, steamPrice: null, trendPercent: 0, isListed: true })));
    await page.route('**/api/items/1/history**', (r) => r.fulfill(json(hist)));
    await page.route('**/api/listings/item/1**', (r) => r.fulfill(json([])));
    await page.goto('/item/1');
    await page.getByRole('button', { name: 'Show ALL price history' }).scrollIntoViewIfNeeded();
    for (const r of ['3M', '1Y']) {
      const btn = page.getByRole('button', { name: `${r} (same as ALL)` });
      await expect(btn).toBeDisabled();
      await expect(btn).not.toHaveAttribute('title', /Not enough price history/);
    }
    await expect(page.getByRole('button', { name: /insufficient history/ })).toHaveCount(0);
  });
});
