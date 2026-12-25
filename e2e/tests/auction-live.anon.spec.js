// A running auction as a viewer sees it with a wrong device clock, and after
// the live bid stream drops and comes back.
const { test, expect } = require('@playwright/test');

async function runningAuction(page) {
  const res = await page.request.get('/api/listings?type=AUCTION');
  const rows = await res.json();
  const row = rows.find(l => l.listingType === 'AUCTION' && l.expiresAt - Date.now() > 3600_000);
  test.skip(!row, 'no running auction on this server');
  return row;
}

for (const days of [-8, 8]) {
  test(`a device clock ${days} days out neither ends nor stretches a running auction`, async ({ page }) => {
    const row = await runningAuction(page);
    await page.addInitScript(ms => { const real = Date.now.bind(Date); Date.now = () => real() + ms; }, days * 86400_000);
    await page.goto(`/item/${row.item.id}?listing=${row.id}`);
    const panel = page.locator('.auction-panel');
    await expect(panel).toContainText('Time left');
    await expect(panel).not.toContainText('Auction ended');
    const hoursLeft = Math.floor((row.expiresAt - Date.now()) / 3600_000);
    if (hoursLeft < 24) await expect(panel).toContainText(new RegExp(`(${[hoursLeft, hoursLeft - 1].map(n => String(Math.max(0, n)).padStart(2, '0')).join('|')}):\\d\\d:\\d\\d`));
  });
}

test('bids made while the stream was down show as soon as it is back', async ({ page }) => {
  const row = await runningAuction(page);
  await page.addInitScript(() => {
    // Hidden, the page skips its timed reads: only the stream can bring this.
    Object.defineProperty(document, 'hidden', { get: () => true });
    window.EventSource = class {
      constructor() { this.on = {}; window.stream = this; }
      addEventListener(k, f) { (this.on[k] = this.on[k] || []).push(f); }
      fire(k, data) { (this.on[k] || []).forEach(f => f({ data })); }
      close() {}
    };
  });
  let bid = null;
  await page.route(`**/api/listings/${row.id}`, async route => {
    const res = await route.fetch();
    const body = await res.json();
    if (bid != null) { body.currentBid = bid; body.bidCount = (body.bidCount || 0) + 1; }
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(`/item/${row.item.id}?listing=${row.id}`);
  const panel = page.locator('.auction-panel');
  await expect(panel).toContainText('Time left');
  await page.waitForTimeout(2000);   // the panel's own first read is done
  await page.evaluate(() => { window.stream.fire('open'); window.stream.fire('error'); });
  bid = 77.25;
  await page.evaluate(() => window.stream.fire('open'));
  await expect(panel).toContainText('$77.25', { timeout: 4000 });
});

test('a bid read by the panel also updates the price in the listing row', async ({ page }) => {
  const row = await runningAuction(page);
  await page.addInitScript(() => {
    window.EventSource = class {
      constructor() { this.on = {}; window.stream = this; }
      addEventListener(k, f) { (this.on[k] = this.on[k] || []).push(f); }
      fire(k, data) { (this.on[k] || []).forEach(f => f({ data })); }
      close() { this.closed = true; }
    };
  });
  await page.goto(`/item/${row.item.id}?listing=${row.id}`);
  await expect(page.locator('.auction-panel')).toContainText('Time left');
  await page.waitForTimeout(2000);
  await page.evaluate(d => window.stream.fire('bid', JSON.stringify(d)),
    { listingId: row.id, currentBid: '77.25', bidCount: (row.bidCount || 0) + 1, expiresAt: row.expiresAt, status: 'ACTIVE' });
  await expect(page.locator('.auction-panel')).toContainText('$77.25');
  await expect(page.locator(`[data-listing-id="${row.id}"]`)).toContainText('$77.25');
});

test('a stream replaced by a newer tab is closed, not reconnected, and the panel polls', async ({ page }) => {
  const row = await runningAuction(page);
  let opened = 0, reads = 0;
  await page.route(`**/api/bids/stream/${row.id}`, r => { opened++;
    return r.fulfill({ status: 200, contentType: 'text/event-stream', body: 'retry: 200\nevent: replaced\ndata: x\n\n' }); });
  page.on('request', q => { if (q.url().endsWith(`/api/bids/listing/${row.id}`)) reads++; });
  await page.goto(`/item/${row.item.id}?listing=${row.id}`);
  await expect(page.locator('.auction-panel')).toContainText('Time left');
  await page.waitForTimeout(1500);
  const before = reads;
  await expect.poll(() => reads, { timeout: 12_000 }).toBeGreaterThan(before);
  expect(opened).toBe(1);
});

test('a link to an auction that is over says so above the other copies', async ({ page }) => {
  const row = await runningAuction(page);
  await page.route('**/api/listings/987654', r => r.fulfill({ json: { ...row, id: 987654, status: 'SOLD', currentBid: 4.1 } }));
  await page.goto(`/item/${row.item.id}?listing=987654`);
  await expect(page.getByTestId('ended-link-note')).toContainText('has ended at $4.10');
  await page.goto(`/item/${row.item.id}?listing=${row.id}`);
  await expect(page.locator('.auction-panel')).toContainText('Time left');
  await page.waitForTimeout(1500);
  await expect(page.getByTestId('ended-link-note')).toHaveCount(0);
});
