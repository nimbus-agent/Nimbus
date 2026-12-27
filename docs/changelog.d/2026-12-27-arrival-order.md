- **2026-12-27: watchers and the knowledge passes no longer miss items that arrive late (gateway; schema V126, no invariant or IPC method change).**
  What changed: a watcher looked only at items newer, by their own time, than its last check, and every sync of any
  connector counted as a check. An incident that arrived behind another connector's sync never fired, and neither did
  a deployment reported when it ended. `nimbus glossary`, `nimbus decisions` and `nimbus pre-mortem` kept their place
  the same way, so the whole history of a connector you added later was never read. Nimbus now numbers items in the
  order they arrive (`item_arrival`, kept by database triggers), and each reader remembers the last number it read.
  Stated bounds: a watcher fires once for an event at one time of its own, and never for an item older than itself or
  more than 7 days old when it arrives; a new or resumed watcher starts from now. Items missed before the upgrade are
  not announced afterwards; `nimbus glossary --rebuild` and `nimbus decisions --rebuild` read everything again. The
  upgrade took 1.4 seconds on a test index of 250,000 items (1.2 GB).
  Who must act: nobody.
