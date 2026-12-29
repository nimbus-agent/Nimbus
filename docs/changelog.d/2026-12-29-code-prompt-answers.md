- **2026-12-29: only the command line and the desktop app see and answer the prompts for running code and for generated
  tools (invariant I63 extended).**
  What changed: the prompts of `nimbus exec`, `nimbus tool create` and `nimbus tool save` carry the whole code. The
  gateway sent them to every program connected to it, and took the answer from any of them, also from the program that had
  asked. Now they go only to connections that declared `cli` or `ui`, and `exec.approvalRespond`, `toolgen.approvalRespond`
  and `toolgen.saveApprovalRespond` refuse every other connection with `-32000` (`ERR_EXEC_FORBIDDEN_CLIENT`,
  `ERR_TOOLGEN_FORBIDDEN_CLIENT`) before they read what it sent. The prompt stays open for the owner. The commands
  themselves work as before.
  Stated bounds: the kind is what a program says about itself, so this holds for honest programs and does not stop one that
  claims to be the command line. Every local program may still ask for a run or a tool; with no command line or desktop app
  connected its request times out (`no_answer`). The desktop app does not show these prompts yet.
  Who must act: only somebody whose own program answered one of these prompts; it must declare its kind as `cli` first
  (`session.declareKind`).
