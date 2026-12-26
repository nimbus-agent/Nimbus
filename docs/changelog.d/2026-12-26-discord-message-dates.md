- **2026-12-26: Discord messages carry the date they were sent, and are read once (gateway; no schema, invariant or IPC change).**
  What changed: every message was stored with the time of its sync as its date, and a channel with
  nothing new had its newest 50 messages read and dated again on every round. A message now has its
  sent or edited time, and each channel's position is kept. Messages already stored are corrected
  once, when the gateway starts, from the time in their Discord id. More than 50 messages between two
  syncs are all read. A short rate limit is waited for; a longer one is shown as a rate limit, not as
  Discord's raw answer. A server or channel the bot may not read is counted in the log, and other
  failures say so.
  Stated bounds: the first sync still reads only the newest 50 messages of each channel; threads are
  not read (the documentation said they were); an edit made after a message was read is not followed.
  Who must act: nobody.
