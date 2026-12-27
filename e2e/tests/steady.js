// @ts-check
// Waits that end when the thing waited for has happened, not when a clock says so.

/** The page has kept one height for a second and a half (a server just started draws its rails late). */
const steady = (page) => page.evaluate(async () => {
  for (let h = -1, since = 0; performance.now() - since < 1500;) {
    if (document.documentElement.scrollHeight !== h) { h = document.documentElement.scrollHeight; since = performance.now(); }
    await new Promise((ok) => setTimeout(ok, 50));
  }
});

/** An answer held back until the test has seen the page without it: `await g.wait` in the route, `g.open()` in the test. */
function gate() {
  let open = () => {};
  const wait = new Promise((ok) => { open = () => ok(undefined); });
  return { wait, open };
}

/** Text the page shows: getByText alone also finds it in the box it was typed in, before it was sent. */
const written = (page, text, opts) => page.getByText(text, opts).and(page.locator(':not(textarea)'));

module.exports = { steady, gate, written };
