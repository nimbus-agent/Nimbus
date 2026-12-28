- **2026-12-27: on Windows, only the pipe's owner can open the gateway's pipe (IPC server; no protocol change).**
  What changed: the named pipe had Windows' default access list, so another account of the same computer could open it
  for reading and receive every broadcast. The gateway now leaves one entry on it, for its owner, right after the
  listen: the account that runs the gateway, or the Administrators group when the gateway runs elevated. Until that has
  settled, about three seconds, a connection gets a session only when it sends something, and one that stays silent for
  five seconds is closed. Every Nimbus client sends at once.
  Stated bounds: macOS and Linux were not affected. If Windows refuses the rule, the gateway starts, logs
  `pipe_server_rule_not_set`, tries again every five seconds, and keeps serving only connections that send. A program of
  your own that uses the client package, declares no kind and only listens, and that connects in the first three
  seconds, is disconnected once and has to connect again. So is one of five or more clients that connect in the very
  moment the rule is set.
  Who must act: nobody.
