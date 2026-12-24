// @ts-check
const { test, expect } = require('@playwright/test');

// Phone market cards carry a round "+" on the picture's lower right corner.
// It must show without hover, which a mouse-less phone browser never fires,
// be a full-size tap target, and cover none of the card's text. On desktop
// the same button sits in the same corner and appears on hover or focus.

async function clearCart(page) {
  await page.goto('/');
  await page.evaluate(async () => {
    const csrf = (document.cookie.match(/sbox_csrf=([^;]+)/) || [])[1] || '';
    await fetch('/api/cart', { method: 'DELETE', credentials: 'same-origin', headers: { 'X-CSRF-Token': decodeURIComponent(csrf) } });
  });
}

// The first market card that has a cart button (auctions and the signed-in
// user's own listings have none), with the boxes the assertions need.
async function measureCard(page) {
  return page.evaluate(() => {
    const card = [...document.querySelectorAll('.grid-card')].find((c) => c.querySelector('.grid-cart-btn'));
    if (!card) return null;
    const r = (el) => { const q = el.getBoundingClientRect(); return { left: q.left, right: q.right, top: q.top, bottom: q.bottom, width: q.width, height: q.height }; };
    const btn = card.querySelector('.grid-cart-btn');
    const details = [...card.querySelectorAll('.grid-thumb, .grid-name, .grid-cat, .grid-price, .grid-steam-price, .grid-footer')];
    return {
      id: card.querySelector('.grid-card-link')?.getAttribute('href') || '',
      card: r(card),
      btn: r(btn),
      opacity: Number(getComputedStyle(btn).opacity),
      text: btn.textContent.trim(),
      details: details.map((d) => ({ cls: d.className, ...r(d) })),
    };
  });
}

const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

test.describe('phone market card', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('shows a round cart button on every card without hover, and it adds the listing', async ({ page }) => {
    await clearCart(page);
    await page.goto('/market');
    await expect(page.locator('.grid-card .grid-cart-btn').first()).toBeAttached({ timeout: 15_000 });

    const m = await measureCard(page);
    expect(m, 'a market card with a cart button').not.toBeNull();
    // @ts-ignore guarded above
    const { card, btn, opacity, text, details } = m;
    expect(opacity, 'button is visible without hover').toBe(1);
    expect(text).toMatch(/Add to cart/);
    expect(btn.width, 'comfortable tap width').toBeGreaterThanOrEqual(40);
    expect(btn.height, 'comfortable tap height').toBeGreaterThanOrEqual(40);
    expect(btn.right, 'button stays inside the card').toBeLessThanOrEqual(card.right);
    // The picture is the one thing it may sit on.
    for (const d of details.filter((x) => !/grid-thumb/.test(x.cls))) {
      expect(overlaps(btn, d), `button must not cover ${d.cls}`).toBe(false);
    }

    const bar = page.locator('.grid-card .grid-cart-btn').first();
    await bar.click();
    await expect(bar).toHaveText(/In cart/, { timeout: 8_000 });
    await expect(bar).toBeDisabled();

    await clearCart(page);
  });
});

test.describe('desktop market card', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('keeps the cart button in the lower right corner of the picture', async ({ page }) => {
    await page.goto('/market');
    await expect(page.locator('.grid-card .grid-cart-btn').first()).toBeAttached({ timeout: 15_000 });
    const m = await measureCard(page);
    expect(m, 'a market card with a cart button').not.toBeNull();
    // @ts-ignore guarded above
    const { btn, details } = m;
    const thumb = details.find((d) => /grid-thumb/.test(d.cls));
    expect(btn.top).toBeGreaterThanOrEqual(thumb.top + thumb.height / 2);
    expect(btn.bottom).toBeLessThanOrEqual(thumb.bottom);
    expect(btn.right).toBeLessThanOrEqual(thumb.right);
  });
});
