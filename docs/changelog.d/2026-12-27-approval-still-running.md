- **2026-12-27: the desktop app says that an approved action is still running (app only; no gateway, IPC, schema or invariant change).**
  What changed: approving a second proposal while the first action still ran gave "Another approval is open", though no window was open, and the result of the first was lost once another proposal was selected. The Approvals page now names the action that is not finished, holds the next Approve button until it is, and then shows how it ended. The rule stays: one approval at a time.
  Who must act: nobody.
