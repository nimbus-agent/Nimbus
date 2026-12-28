- **2026-12-27: a connector's program stops after five minutes without use, as it was meant to.**
  What changed: every sync of a connector pushed the time-out of its program back, though the sync does not use it. A connector that syncs more often than every five minutes kept its program, about 130 MB each, until Nimbus was closed. Syncs no longer do that. A tool call now counts as use, so a long question to a local model does not lose a connector between two of its calls.
  Who must act: nobody. No schema, invariant or IPC change.
