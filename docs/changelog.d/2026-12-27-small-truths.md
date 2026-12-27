- **2026-12-27: a deployment you report from the command line belongs to its service at once, and deleting a shared Google or Microsoft key stops the connectors that used it.**
  What changed: `nimbus deploy annotate` now looks its service up in `nimbus.toml`, as the HTTP route already did, so incidents and watchers see it without `nimbus index regraph`. `nimbus vault delete google.oauth` (or `microsoft.oauth`) found no user of the key once it was gone, and left their processes running with the old sign-in; they are looked up first now.
  Who must act: nobody.
