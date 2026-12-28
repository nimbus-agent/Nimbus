- **2026-12-27: a stop that arrives while an extension starts is handled (`platform/sandbox/sandbox-wrapper.ts`).**
  What changed: the sandbox wrapper registered its SIGTERM, SIGINT and SIGHUP handlers after it had
  started the child. A stop in between ended the process at once, so the network observation file and
  the forwarder's socket folder were not closed. The handlers are now in place before the spawn.
  Stated bounds: a stop before the child has reported its start still counts no run. When the gateway
  stops an extension on Windows no handler runs, as before.
  Who must act: nobody.
