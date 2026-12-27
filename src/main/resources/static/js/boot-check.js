// Classic script, loaded before React and main.js. A file that cannot be fetched
// (the server restarting, a dropped connection) stops the whole app before any
// of its own error handling exists, so the loading skeleton stayed up forever.
// The browser reports it as an `error` event on the <script> element.
(function () {
  // A browser set to block site data throws on the very name localStorage, which
  // stopped the app on its first line. What is kept then lasts for this page only.
  ['localStorage', 'sessionStorage'].forEach(function (name) {
    try { window[name].getItem('sb'); return; } catch (_) {}
    var box = Object.create({
      pageOnly: true,
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(this, k) ? this[k] : null; },
      setItem: function (k, v) { this[k] = String(v); },
      removeItem: function (k) { delete this[k]; },
      key: function (i) { return Object.keys(this)[i] || null; },
      get length() { return Object.keys(this).length; }
    });
    try { Object.defineProperty(window, name, { value: box, configurable: true }); } catch (_) {}
  });
  function show() {
    var root = document.getElementById('root');
    // Only while the skeleton is still there: a running app handles its own.
    if (!root || !root.querySelector('.boot-skel')) return;
    root.innerHTML =
      '<main id="main" class="err-shell"><div class="err-card" role="alert">' +
      '<h1 class="err-reason">SkinBox did not finish loading</h1>' +
      '<p class="err-msg">Part of the page could not be fetched. This is usually brief.</p>' +
      '<div class="err-actions"><button type="button" class="btn btn-accent">Try again</button></div>' +
      '</div></main>';
    root.querySelector('button').addEventListener('click', function () { location.reload(); });
  }
  window.addEventListener('error', function (e) {
    if (e.target && e.target.tagName === 'SCRIPT') show();
  }, true);
  // The front page's opening pictures come with the page itself. Like every
  // other picture they show whole, not a strip at a time.
  document.querySelectorAll('.boot-skel .item-img').forEach(function (img) {
    if (img.complete) return;
    img.classList.add('loading');
    img.addEventListener('load', function () { img.classList.remove('loading'); });
  });
})();
