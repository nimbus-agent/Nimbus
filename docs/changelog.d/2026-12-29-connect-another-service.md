- **2026-12-29: the desktop app can connect another service after the first-run setup.**
  What changed: Settings → Connectors has a "Connect another service" button. It lists every built-in service that
  is not connected yet, with a search field and the service's own way to sign in: the browser, the form for Jira
  and Confluence, the token field for monday.com, or the command to run in a terminal. Until now the app offered
  sign-in only during the first-run setup, and only for the services suggested there. Also repaired: the app
  stopped waiting for a browser sign-in after 30 seconds and showed an error, in the first-run setup too; it now
  waits as long as the gateway does, five minutes. Whoever closed the browser page can press "Stop waiting" and
  try again. The text under a terminal command no longer promises that the command signs in, because for some
  services it names the settings to store instead.
  Stated bounds: most services still need the terminal. Sources on the computer itself (local files, git blame,
  Obsidian, OpenAPI files, Trivy) are not listed, because there is nothing to sign in to. A service leaves the
  list after its first sync, not at the moment of signing in. Extensions and own MCP servers are set up elsewhere.
  Who must act: nobody.
