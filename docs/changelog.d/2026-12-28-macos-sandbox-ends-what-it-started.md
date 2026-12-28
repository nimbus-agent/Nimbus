- **2026-12-28: on macOS a sandboxed process ends with everything it started (`platform/sandbox/process-group.ts`).**
  What changed: a script that left a background process behind kept `nimbus exec run` waiting for that process, past
  the time limit, and the process lived on. Stopping a connector or an extension left behind what it had started, and
  one that ignores the end of its input kept running itself. The macOS runner now starts each child in a process group
  of its own and ends the whole group when the child exits or when the process that started it does. Linux and Windows
  already did this; a new test stops a real sandboxed child, and the child's own child, on all three.
  Stated bounds: on macOS a process that starts a session of its own is outside the group and lives on. It holds up
  `nimbus exec run` for a second at most; one that a connector started can still hold up the connector's end. A gateway
  or sandbox wrapper that crashes or is killed ends nothing there, and neither does a gateway whose terminal is closed.
  Who must act: nobody.
