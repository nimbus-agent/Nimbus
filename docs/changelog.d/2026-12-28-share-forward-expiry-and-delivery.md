- **2026-12-28: `nimbus share` says what happened: received shares can be forwarded, a bad expiry is refused (gateway, CLI).**
  What changed: `nimbus share forward` never worked for a share you had received, only for your own: the gateway looked in the
  wrong table and the command then said `owner did not approve the forward`, though nobody had been asked. It works now, with
  this gateway's signed hop added, after the same approval as before. A hash that is not stored here and a recipient that is
  not paired are named as such. An approved forward whose delivery fails is in the audit log as not delivered (it was in no
  log). A forward you did not approve exits with 1. `queued` now says why: no address is known for the recipient.
  `nimbus share create --expires 7days` (or any other value the command cannot read, or `0d`) made a share that never expires,
  without a word; it is refused now, before anything is sent. `--expires` also takes weeks (`2w`).
  `nimbus share create --to-peer <peer>` printed `Shared: <hash>` even when the peer is not paired or could not be reached;
  it prints `Not delivered: <hash>` and exits with 1.
  Stated bounds: a share made earlier with a mistyped expiry still never expires. A forward to a paired gateway that is off is
  not queued: it fails with the connection error, and you run it again.
  Who must act: nobody.
