// The menu button that small screens get in place of the header links.
(function () {
  var menu = document.getElementById("menu"), button = document.getElementById("burger");
  if (!menu || !button) return;
  function set(open) { menu.classList.toggle("open", open); button.setAttribute("aria-expanded", String(open)); }
  button.addEventListener("click", function () { set(!menu.classList.contains("open")); });
  menu.addEventListener("click", function (e) { if (e.target.closest("a")) set(false); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && menu.classList.contains("open")) { set(false); button.focus(); } });
})();
