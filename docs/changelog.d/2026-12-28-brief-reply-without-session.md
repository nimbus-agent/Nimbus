- **2026-12-28: a brief that can never arrive ends at once.**
  What changed: when the Gateway accepts a request for a brief but its reply names no session, every CLI command that shows a brief says so at once instead of waiting up to two minutes. `/standup` in `nimbus tui` waits like the commands do now, with the same time limit (`NIMBUS_BRIEF_TIMEOUT_MS`), and ends when the connection closes.
  Who must act: nobody.
