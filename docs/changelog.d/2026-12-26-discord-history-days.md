- **2026-12-26: Discord reads 90 days of messages, and you can change how many (gateway; no schema, invariant or IPC change).**
  What changed: the first sync read the newest 50 messages of each channel and nothing older. It now
  goes on to the older ones, back to 90 days, also for a Discord that is already connected.
  `[connectors.discord] history_days` sets another number of days (1 to 3650) or `"all"`. Raising it
  later reads the messages that were skipped; lowering it stops further reading and deletes nothing.
  Every channel has its newest messages before any gets an older page, and each gets at most 100
  older messages a round, so one busy channel does not hold up the others.
  Stated bounds: the newest 50 messages of each channel are read whatever their age; the setting is
  read when the gateway starts.
  Who must act: nobody; to keep reading few older messages, set `history_days = 1` before upgrading.
