// Classic script, loaded before React and main.js. A file that cannot be fetched
// (the server restarting, a dropped connection) stops the whole app before any
// of its own error handling exists, so the loading skeleton stayed up forever.
// The browser reports it as an `error` event on the <script> element.
(function () {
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
