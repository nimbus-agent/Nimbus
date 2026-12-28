- **2026-12-28: JS license audit accepts all reviewed sharp libvips platforms.**
  What changed: `audit:js-licenses` recognises the ten pinned macOS and Linux libvips native packages, and a lockfile test detects missing or stale pins on every host.
  Stated bounds: the LGPL exception remains package- and version-specific; no change to dependencies or the global license allowlist.
  Who must act: nobody; review and update the exact pins when sharp moves.
