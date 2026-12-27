- **2026-12-27: the CLI resolves its paths and profile once (internal; no schema or invariant).**
  What changed: the CLI's paths are split into `getCliBasePaths()`, which never fails on the profile, and
  `requireProfilePaths()`, for a command that opens the profile's files. A parity test holds the
  gateway's and the CLI's folders equal. File locations are unchanged.
  Who must act: nobody.
