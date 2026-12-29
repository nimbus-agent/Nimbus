- **2026-12-29: a share has its line in the egress ledger before it leaves (I29; new `share` class; static D22).**
  What changed: `nimbus share create --http` writes a line (`share.http.send`: the host and the content hash) before
  the share is sent. The same now holds for the two other ways the feature contacts something: `nimbus verify-share`
  with an address (`share.http.read`, one line per redirect) and each step of `--replay` (`share.replay.step`: the
  connector and the tool). If a line cannot be written, the request is not made: the command fails with
  `ERR_SHARE_NOT_LEDGERED` and says what did not happen. Before this, `nimbus prove` could report `0` for a time in
  which a share was published. New limits: 30 seconds for sending or reading, and at most five redirects and 64 MiB for
  reading; each redirect is checked like the first address, so one into a private network is refused. A share naming a
  tool that belongs to no known connector reports that step as `missing-connector`. `docs/cli/share.md` lists the lines.
  The page about the ledger no longer says that the question classifier of `ask` is left out: it has had a line since
  2026-08-28.
  Stated bounds: a line says that a request was about to be made, not that the share arrived. A share handed to a
  teammate's gateway and a connector call made for a teammate still have no line. A step's line stands for one tool
  call, for which a connector may make several requests. `nimbus prove` reports a time span that contains the update as
  `indeterminate`.
  Who must act: nobody.
