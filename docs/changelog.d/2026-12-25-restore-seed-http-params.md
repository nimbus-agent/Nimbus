- **2026-12-25: the desktop restore takes the 24-word recovery seed, and the HTTP API refuses a query parameter it cannot read (no schema, invariant or IPC change).**
  The restore wizard had 12 boxes for a seed that has 24 words, so a backup could be opened in the
  app only with its passphrase. It has 24 now, and a seed is accepted in any letter case and spacing.
  `GET /v1/items`, `/v1/audit`, `/v1/egress` and `/v1/egress/prove` answered an unreadable `limit`
  with a 500, or ignored an unreadable `since`, `until` or `before` and answered for everything;
  each is now a 400 `invalid_request` that names the field. A web clip dated before 1970 or from
  2100 on is refused, because it sorted ahead of or behind everything else. The reference now
  says what feeds the DORA metrics, which `nimbus ask` keeps a session, what `nimbus run` prints,
  how many MCP tools there are, and that a refused address counts toward the PDF limit.
