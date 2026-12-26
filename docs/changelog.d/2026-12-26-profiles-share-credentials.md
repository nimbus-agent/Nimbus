- **2026-12-26: the documentation and the apps say what a profile really separates (no schema, invariant or IPC change).**
  What changed: the website, the CLI reference and the desktop app said that each profile has its own
  credentials, and the website also its own index, watchers and audit log. None of that was ever built:
  a profile changes settings and role packs only. The texts now say so, `nimbus profile create` and
  `nimbus profile help` say it too, and the unused `ProfileManager.vaultKeyPrefix()` is gone. The
  advice to run `nimbus connector remove` before deleting a profile is removed, since it would remove
  the service for every profile. Truly separate profiles are to be designed.
  Who must act: anyone who relied on a profile to keep accounts or data apart. Use a separate user
  account on the computer for each until then.
