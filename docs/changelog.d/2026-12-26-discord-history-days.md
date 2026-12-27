- **2026-12-26: Discord reads 90 days of messages, and you can change how many (gateway; no schema, invariant or IPC change).**
  What changed: the first sync read the newest 50 messages of each channel and nothing older. It now
  goes on to the older ones, back to 90 days, also for a Discord that is already connected.
  `[connectors.discord] history_days` sets another number of days (1 to 3650) or `"all"`. Raising it
  later reads the messages that were skipped; lowering it stops further reading and deletes nothing.
  A first sync reads the newest messages of every channel before any older ones. After that a visit
  to a channel reads its new messages and then at most 100 older ones, so one busy channel does not
  hold up the others.
  Stated bounds: a Discord that is already connected has the messages it stored in that period read
  once more, and an edit made since is then taken over; the newest 50 messages of each channel are read
  whatever their age; the setting is
  read when the gateway starts.
  Who must act: nobody; to keep reading few older messages, set `history_days = 1` before upgrading.
