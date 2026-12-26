- **2026-12-26: one list of ticket trackers and one writer of their shared metadata (no schema, invariant or IPC change).**
  What changed: Jira, Linear and GitHub are listed once, in `packages/gateway/src/trackers/`, and the
  briefing, deadline notices, on-call handoff, "my work", pre-mortem, decisions and glossary sources,
  embedding routing, item history and `index rebody` read that list. The Jira and Linear sync write the
  shared ticket keys through one function. A test fails when another gateway file lists trackers of its
  own. This prepares for another tracker; rows, briefs and messages are the same as before.
  Who must act: nobody.
