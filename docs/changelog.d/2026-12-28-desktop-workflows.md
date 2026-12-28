- **2026-12-28: the desktop Workflows page no longer breaks the workflows it saves, and a fresh install sees the first-run wizard again.**
  What changed: the editor in `packages/ui` wrote steps the gateway does not run, showed a workflow made
  with the CLI as empty fields and overwrote it on Save. A prompt step is now edited as text and keeps its
  label, `continueOnError` and `when`; any other step is shown as its JSON. A step that could never run is
  not sent. A new workflow can no longer replace one that has its name already. Saving a scheduled
  workflow keeps its schedule. A failed run or delete shows its reason. The
  connector count leaves out `not_configured` rows, so the wizard, the Syncing page and the Dashboard's
  onboarding link are right again.
  Stated bounds: the app cannot set or change a schedule. A workflow saved by the old editor still holds
  steps that do not run; the app shows them as JSON and will not save them until they are replaced.
  Who must act: owners of a workflow made in the desktop app, by writing its steps again.
