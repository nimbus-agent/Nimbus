- **2026-12-30: An incident lists every deployment that may matter, with the reasons for and against each.** **What
  changed:** a record named one deployment, the last before the alert. It now lists those of the service, and of the
  services it directly depends on, that started in the window before the alert (`incident_window_minutes`), at most five
  of each, and counts the rest. Under each stand the facts: how long before the alert it started, an alert during its
  rollout, new Sentry errors between its start and the alert, a failed CI run; and what speaks against it, an
  unsuccessful report or the same commit as before. One that was undone after the alert (a rollback Nimbus ran, an
  earlier commit deployed again, a merged revert) stands first, under "More than timing". The list is in `nimbus
  incident show`, `investigate` and `postmortem`, in the pushed on-call brief and on the Incidents page of the desktop
  app. A model never sees or rewrites it. **The confidence number is gone:** a remediation proposal gives the same
  reasons instead (`confidence` stays in the JSON and is always null), and a pushed brief carries a rollback before a
  repeated action. Also fixed: update drafts and on-call headlines count a deployment's minutes from its start, and
  `nimbus why` names the newest of several deployments close to an incident. **Stated bounds:** everything listed is
  timing, not a proven cause, and undoing a deployment is often a precaution; only services in `nimbus.toml` count; a
  deployment reported without a run id is replaced by the next report of the same commit, so Nimbus cannot see that it
  was undone, and the list says so; new errors need `sentry_projects`; a revert is recognised by its title; briefs
  pushed before this keep their old text. **Who must act:** nobody. Open records get one new version when they are next
  assembled. Send the run id with a deployment report to have undone deployments recognised.
