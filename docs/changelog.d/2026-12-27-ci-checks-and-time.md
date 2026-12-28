- **2026-12-27: the desktop CI job checks the app it builds, and several jobs stop spending time and cache on nothing (CI only).**
  What changed: `e2e-desktop` now checks that every sidecar is in the built app and that the packaged
  CLI and gateway run (`scripts/desktop/check-desktop-bundle.ts`); it installs no browser, and its
  labelled PR job also runs on a PR without Rust changes. The UI tests on macOS and Windows moved to
  the static job; only the first shard of each OS typechecks; the download cache is restored only
  when `node_modules` was not; the Cargo cache key covers `rust-toolchain.toml`; a closed pull
  request's caches are deleted (`.github/workflows/cache-cleanup.yml`). The release-train gate no
  longer takes any title with the word `sdk` or `client` for a version bump in progress.
  `audit:consumed-by` compares, file by file, which workflows read a secret with the register of
  secrets (18 differences corrected), and refuses a called workflow that reads a secret it does not
  declare, because that is always empty (five such reads removed).
  Stated bounds: no window is opened or driven. On Windows the check reads `target/release`, not the
  installer's payload. On Linux it runs the programs from the `.deb`, not the AppImage.
  Who must act: nobody.
