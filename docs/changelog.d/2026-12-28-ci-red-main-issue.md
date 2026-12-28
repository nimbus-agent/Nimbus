- **2026-12-28: a red CI run on `main` opens an issue, and document changes are checked before the merge (CI only).**
  What changed: two new jobs in `ci.yml` keep one issue open while the tests, or the desktop build, are red on `main`,
  and close it on the next green run (`scripts/ci/report-ci-health.ts`). A slow run of an older push never closes what a
  newer one opened. `audit:doc-refs`, `audit:status-drift` and the tests of `scripts/structure-audit` moved to
  `_structure.yml`: a documentation-only pull request skips the job they were in, so a mistake turned `main` red after
  the merge. A change of `rust-toolchain.toml` or of the actions that set Rust up now runs the Rust jobs. The Rust scans of
  `security.yml` could be skipped by a race while the list of changed files was read; that is closed. A security run that
  somebody cancels no longer opens "Security gate is red on main".
  Stated bounds: a red run of an older push that ends after a newer green one leaves its issue open until the next green
  run. The document checks run once per push, on Ubuntu, and no longer hold back a release.
  Who must act: nobody.
