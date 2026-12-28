- **2026-12-28: the CLI's log no longer holds what you typed (`packages/cli/src/lib/logged-command.ts`; no schema, invariant or IPC change).**
  What changed: each `nimbus` command wrote its whole command line to `cli-<date>.log` in the log folder, on your computer only. That included a secret given on the command line: `connector auth --token`, `vault set <key> <value>`, `data export --passphrase`. The log now keeps the command's name, its option names and the number of other words.
  Stated bounds: log files written before the update are not changed.
  Who must act: anyone who gave a secret on a command line before. Delete the `cli-*.log` files in the log folder, and replace the secret at its provider if others can read that folder or its backups.
