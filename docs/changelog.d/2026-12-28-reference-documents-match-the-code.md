- **2026-12-28: the architecture, schema and command references say what the code does (docs only).**
  What changed: more than 220 statements in `docs/architecture.md`, `docs/schema-reference.md`, `docs/cli-reference.md`,
  one roadmap line and the IPC skill were checked against the code and corrected. The ones a user would notice are in the
  command reference. `nimbus data delete` erases one service's items, history, people, graph nodes, sync position and
  credentials, not the audit log, and the log records the approval, not the counts. The LAN server starts with
  `[federation] enabled = true`, not with `[lan]`, and `nimbus lan grant` unlocks nothing today. A plain workflow step only
  reads and writes text, so the examples that promised to move files or send an e-mail are gone. The marketplace drawing in
  `docs/architecture.md` shows the panel that ships, and the agent checklist names the eight agents that have no
  end-to-end test.
  Stated bounds: open and planned rows of `docs/roadmap.md` were not judged.
  Who must act: nobody.
