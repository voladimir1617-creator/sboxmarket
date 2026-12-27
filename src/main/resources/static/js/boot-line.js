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
