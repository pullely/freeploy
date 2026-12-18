// Product Hunt launch bar wording, by date in India time (UTC+05:30).
// Dec 18-19: "live today". Dec 20-29: "launched on December 18". From Dec 30: hidden.
(function () {
  var bar = document.getElementById('launch-bar');
  if (!bar) return;
  var now = Date.now();
  var liveUntil = Date.UTC(2026, 11, 19, 18, 30);   // Dec 20, 00:00 IST
  var shownUntil = Date.UTC(2026, 11, 29, 18, 30);  // Dec 30, 00:00 IST
  if (now >= shownUntil) { bar.hidden = true; return; }
  if (now >= liveUntil) {
    bar.querySelector('[data-launch="live"]').hidden = true;
    bar.querySelector('[data-launch="after"]').hidden = false;
  }
})();
