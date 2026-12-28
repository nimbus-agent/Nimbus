- **2026-12-28: a share with an unreadable expiry is refused, and one the teammate did not get says so (CLI).**
  What changed: `nimbus share create --expires 7days` (or any other value the command cannot read, or `0d`) made a share
  that never expires, without a word; it is refused now, before anything is sent. `--expires` also takes weeks (`2w`).
  `nimbus share create --to-peer <peer>` printed `Shared: <hash>` even when the peer is not paired or could not be reached;
  it prints `Not delivered: <hash>`, says how to send it again with `nimbus share forward`, and exits with 1.
  Stated bounds: a share made earlier with a mistyped expiry still never expires.
  Who must act: nobody.
