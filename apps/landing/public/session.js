// freeploy-mcp-oauth MO3: a visitor signed in to the console (which leaves the fp_signed_in hint on freeploy.io; it
// holds no token) sees Dashboard instead of Sign in, and Go to dashboard instead of Use the managed version.
// The header's Sign up button goes away.
(function () {
  if (!/(?:^|;\s*)fp_signed_in=1(?:;|$)/.test(document.cookie)) return;
  var links = document.querySelectorAll("a[data-signed-in-text]");
  for (var i = 0; i < links.length; i++) {
    links[i].textContent = links[i].getAttribute("data-signed-in-text");
    links[i].setAttribute("href", "https://app.freeploy.io/");
  }
  var out = document.querySelectorAll("a[data-signed-out]");
  for (var j = 0; j < out.length; j++) out[j].hidden = true;
})();
