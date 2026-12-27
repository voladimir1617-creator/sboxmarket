const { test, expect } = require('@playwright/test');

// The item page under its first screen: the chart keeps time to scale and can
// be read by finger, a bid is not judged as a price, and the zoom enlarges.

const DAY = 86_400_000;
const rows = (daysAgo) => daysAgo.map((d, i) => {
  const at = Date.now() - d * DAY - 60_000;
  return { id: i + 1, price: 10 + i, volume: 1, recordedAt: at,
    dayLabel: new Date(at).toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric', timeZone: 'UTC' }) };
});
const history = (page, list) => page.route('**/api/items/*/history', (r) => r.fulfill({ json: list }));
const chart = (page) => page.locator('.chart-wrap svg.chart');
const xs = (page) => chart(page).locator('polyline').evaluate((l) => l.getAttribute('points').split(' ').map((p) => Number(p.split(',')[0])));

test('days on the price chart sit where they fall in time', async ({ page }) => {
  await history(page, rows([100, 10, 5, 0]));
  await page.goto('/item/12');
  await page.getByRole('button', { name: 'Show ALL price history' }).click({ timeout: 20_000 });
  const x = await xs(page);
  expect(x).toHaveLength(4);
  expect(x[1]).toBeCloseTo(540, 0);   // 90 of 100 days along a 600-wide chart
  expect(x[2]).toBeCloseTo(570, 0);
  // Neither middle day is near the centre: only the two outer dates are written.
  await expect(chart(page).locator('text.axis-tick', { hasText: /\d{4}$/ })).toHaveCount(2);
});

test('a range with sales of its own does not reach back to an older one', async ({ page }) => {
  await history(page, rows([100, 10, 5, 0]));
  await page.goto('/item/12');
  await page.getByRole('button', { name: 'Show 1M price history' }).click({ timeout: 20_000 });
  await expect.poll(() => xs(page).then((x) => x.length)).toBe(3);
});

test('the day under the pointer is read beside the line, inside the chart', async ({ page }) => {
  await history(page, rows([20, 15, 10, 5, 0]));
  await page.goto('/item/12');
  await chart(page).scrollIntoViewIfNeeded({ timeout: 20_000 });
  const c = await chart(page).boundingBox();
  for (const part of [0.01, 0.5, 0.99]) {
    await page.mouse.move(c.x + c.width * part, c.y + 40);
    const t = await page.locator('.chart-wrap .sparkline-tooltip').boundingBox();
    expect(t.y).toBeGreaterThanOrEqual(c.y - 1);
    expect(t.y + t.height).toBeLessThan(c.y + c.height);
    expect(t.x).toBeGreaterThanOrEqual(c.x);
    expect(t.x + t.width).toBeLessThanOrEqual(c.x + c.width + 1);
  }
  await page.mouse.move(c.x + 10, c.y - 60);
  await expect(page.locator('.chart-wrap .sparkline-tooltip')).toHaveCount(0);
});

test('one day of sales says what the chart is waiting for', async ({ page }) => {
  await history(page, rows([3]));
  await page.goto('/item/12');
  await expect(page.locator('.chart-empty')).toHaveText('Not enough sales to chart yet.', { timeout: 20_000 });
});

test('an item with only an auction is not called a deal for its running bid', async ({ page }) => {
  await history(page, rows([20, 15, 10, 5, 0]).map((r) => ({ ...r, price: r.price * 1000 })));
  await page.goto('/item/32');
  await expect(chart(page)).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.modal-listing-row').first()).toContainText(/top bid|opening bid/);
  await expect(page.getByText('30-day range')).toBeVisible();
  await expect(page.getByText('Below its 30-day low')).toHaveCount(0);
  await expect(page.getByText(/in 30 days$/).filter({ hasText: '%' })).toHaveCount(0);
});

test('the full-size picture can be enlarged and put back, by mouse and by keyboard', async ({ page }) => {
  await page.goto('/item/12');
  await page.locator('.modal-preview-zoom').click({ timeout: 20_000 });
  const frame = page.locator('.item-lightbox-frame');
  const wide = () => frame.evaluate((f) => Math.round(f.scrollWidth / f.clientWidth));
  // The test server has no picture host: stand one in so the frame has something to enlarge.
  await frame.evaluate((f) => { f.innerHTML = '<svg class="item-img" viewBox="0 0 1 1"></svg>'; });
  expect(await wide()).toBe(1);
  const b = await frame.boundingBox();
  await page.mouse.click(b.x + b.width * 0.9, b.y + b.height * 0.9);
  await expect.poll(wide).toBe(2);
  await expect.poll(() => frame.evaluate((f) => f.scrollLeft / (f.scrollWidth - f.clientWidth))).toBeGreaterThan(0.8);
  await page.getByRole('button', { name: 'Zoom out' }).press('Enter');
  await expect.poll(wide).toBe(1);
  await page.keyboard.press('Escape');
  await expect(frame).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test('a tap on the chart shows that day and leaves it up', async ({ page }) => {
    const list = rows([20, 15, 10, 5, 0]);
    await history(page, list);
    await page.goto('/item/12');
    await chart(page).scrollIntoViewIfNeeded({ timeout: 20_000 });
    const c = await chart(page).boundingBox();
    await page.touchscreen.tap(c.x + c.width * 0.26, c.y + 40);
    await page.waitForTimeout(400);
    await expect(page.locator('.chart-wrap .sparkline-tooltip')).toContainText(list[1].dayLabel);
  });
  test('the full-size picture is as wide as the screen', async ({ page }) => {
    await page.goto('/item/12');
    await page.locator('.modal-preview-zoom').click({ timeout: 20_000 });
    expect((await page.locator('.item-lightbox-frame').boundingBox()).width).toBe(390);
  });
});
