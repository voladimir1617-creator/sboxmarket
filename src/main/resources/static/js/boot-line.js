// Classic script, first inside the loading shapes. The pending-trade line
// (PendingTradeReminder in app.js) has its place before the header is first
// painted, or the header moved down when the app took over.
(function () {
  try {
    var wait = JSON.parse(localStorage.getItem('sb_trade_wait'));
    if (!wait || String(wait.me) !== localStorage.getItem('sb_signed_in')) return;
    if (/^\/profile.*trades/.test(location.pathname + location.search)) return;
    var line = document.createElement('div');
    line.className = 'announce-banner pending-trade-nudge';
    document.currentScript.after(line);
  } catch (_) {}
})();
// The demo's notice comes with the page (OpenGraphController.withDemoNotice) and
// is drawn here as AnnouncementBanner in app.js draws it, for the same reason.
(function () {
  try {
    var meta = document.querySelector('meta[name="demo-notice"]');
    var notice = meta && JSON.parse(meta.content);
    if (!notice || Number(localStorage.getItem('sb_announce_dismissed')) === notice.id) return;
    var line = document.createElement('div');
    line.className = 'announce-banner sev-info';
    [['icon', 'ℹ'], ['text', notice.message], ['close', '✕']].forEach(function (part) {
      var el = document.createElement(part[0] === 'text' ? 'div' : 'span');
      el.className = 'announce-banner-' + part[0];
      el.textContent = part[1];
      line.appendChild(el);
    });
    document.currentScript.after(line);
  } catch (_) {}
})();
// The first cards' pictures (OpenGraphController.injectCardPictures). Asked for
// the moment app.js is in: earlier they shared the line with it and held the
// whole page back, and left to app.js they waited until it had run.
(function () {
  var app = document.querySelector('link[rel="modulepreload"][href*="/js/app.js"]');
  var go = function () {
    document.querySelectorAll('link[rel="card-picture"]').forEach(function (l) { l.rel = 'preload'; });
  };
  if (!app) return;
  if (performance.getEntriesByName(app.href).some(function (e) { return e.responseEnd > 0; })) go();
  else app.addEventListener('load', go);
})();
// The page's words wait for their typeface (.boot-type in index.html), but
// not for long: after a second and a half they show in the browser's own.
(function () {
  try {
    var words = '1em Archivo';
    if (document.fonts.check(words)) return;
    var page = document.documentElement;
    var show = function () { page.classList.remove('boot-type'); };
    page.classList.add('boot-type');
    document.fonts.load(words).then(show, show);
    setTimeout(show, 1500);
  } catch (_) {}
})();
