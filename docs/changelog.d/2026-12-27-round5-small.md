- **2026-12-27: three wrong answers in the terminal (gateway, CLI; no schema or invariant change).**
  What changed: a gateway that finds a broken profile name says where the name is and what to do,
  instead of program code and a hint about missing system dependencies, and `nimbus doctor` no longer
  says "restart to apply" for such a name. `nimbus approvals list` names the desktop app, not a
  command the gateway refuses, when `[mcp_sink] approve_in = "desktop"` (`approvals.list` now also
  answers `approveIn`). `nimbus connector history` works for the sources that `connector list` shows
  without a sign-in: `filesystem`, `obsidian`, `openapi` and `blame`.
  Who must act: nobody.
