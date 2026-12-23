- **2026-12-23: each PR adds its own changelog file (repository only; no change to the app).**
  What changed: a PR adds `docs/changelog.d/<date>-<topic>.md` instead of editing the top of this file, where every merge put all other open PRs in conflict. After each release `collect-changelog.yml` opens a release-bot PR that moves the entries here. `bun run audit:changelog` checks them, on documentation-only PRs too.
  Stated bounds: between releases the newest entries are only in the folder.
  Who must act: contributors, who follow `docs/changelog.d/README.md`.
