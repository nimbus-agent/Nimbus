- **2026-12-26: the gateway, CLI and desktop shell resolve their paths and profile once (internal; one change to `gateway.json`; no schema or invariant).**
  What changed: the paths carry `runtimeDir`, `baseConfigDir` and `profile`, the CLI is split into
  `getCliBasePaths()` and `requireProfilePaths()`, and `gateway.json` also records `profile` and
  `dataDir`, which readers that do not know them ignore. File locations are unchanged.
  Who must act: nobody.
