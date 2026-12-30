// Runs before the first paint, so a chosen theme never flashes the other one. It is a file of its own
// because the policy of the app server allows no script inside the page.
(function () {
  try {
    var theme = localStorage.getItem("books-mcp.theme");
    if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
    if (localStorage.getItem("books-mcp.learn") === "off") document.documentElement.dataset.learn = "off";
  } catch (error) {
    // A browser that refuses storage shows the theme of the system.
  }
})();
