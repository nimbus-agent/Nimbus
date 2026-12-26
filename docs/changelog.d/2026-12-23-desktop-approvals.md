- **2026-12-23: approve an outside agent's proposal in the desktop app (`I7`: the renderer allowlist goes from 136 to 139; no schema change, no new invariant).**
  What changed: a new Approvals page lists what outside agents ask to do, shows the whole input and declines. Approve opens dialogs drawn by the operating system, which show the complete action; the usual prompt follows. The app's web page cannot approve on its own: `approvals.approve` is not on its allowlist, and only the shell's new `approve_proposal` command sends it.
  Stated bounds: a program running under your account can still imitate the app, or run `nimbus approvals <id>` in a terminal. An action longer than ten dialog pages is approved in a terminal.
  Who must act: nobody.
