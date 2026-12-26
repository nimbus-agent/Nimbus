- **2026-12-25: A source that is removed and connected again syncs at once, and a removal leaves no names behind (gateway, CLI and desktop; no schema, invariant or IPC method change).**
  What changed: after `nimbus connector remove` and a new `nimbus connector auth`, the source answered "Unknown
  service" until the gateway restarted; signing in now puts it and the syncs that use its credentials back on the
  schedule. A removal also deletes the repositories, channels and people in the relationship graph that only that
  source led to; their names stayed there before. `nimbus connector sync` during a rate limit says for how long
  and stops, instead of waiting without a word. `nimbus data export`, `nimbus data import` and the desktop app's
  backup windows now say that the settings files are not in a backup, and which files to copy.
  Stated bounds: a source set up with `nimbus vault set` still needs a restart after it was removed. Names left by
  a removal before this version stay until that source is removed again. A sync can still wait when only a
  companion of the source (GitHub Actions for GitHub) hit the shared limit.
  Who must act: nobody.
