- **2026-12-29: after a crash of the gateway, a command says that it is not running.**
  What changed: a gateway that crashed, was killed or lost its power leaves `gateway.json` behind. Every command but
  `nimbus status` then ended with the bare text of the operating system, such as
  `connect ENOENT \\.\pipe\nimbus-gateway`. They now say "Gateway is not running. Start with: nimbus start" and name the
  socket nobody listens on. `nimbus profile switch`, `nimbus update` and `nimbus config explain` treat this state like
  one without a `gateway.json`, and the commands that print a brief (`nimbus standup`, `nimbus glossary` and others) end
  with the documented exit code 1, no longer 2.
  Who must act: nobody.
