- **2026-12-29: You can see whether a running sync works or is stuck.** What changed: in a terminal,
  `nimbus connector sync <name>` shows one live line until the sync is done: the time, the items saved, the last
  activity, a wait for the service's request limit, or how many syncs are ahead of it. After two minutes of silence it
  says that the sync may be stuck. It ends with the result, or with the reason and exit code 1. Before, it returned
  after the first part of a long sync and always said "Sync requested". The same facts are in `connector list`,
  `connector status`, Settings → Connectors and the last set-up step of the desktop app. New: `--no-wait` returns as
  soon as the sync is accepted.
  Stated bounds: a connector that makes one long call looks silent, so "may be stuck" can be wrong; nothing is stopped
  because of it. No percentage. The numbers begin at zero when the gateway restarts. A paired gateway that may read
  the connector status sees them too.
  Who must act: a script that looks for "Sync requested" in the output must look for "Synced", or use `--no-wait`.
