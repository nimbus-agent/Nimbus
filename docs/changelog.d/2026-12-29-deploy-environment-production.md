- **2026-12-29: a deployment to `production` is linked to a service whose settings say `production`.**
  What changed: with `deploy_environments = ["production"]` in `[ci.service.<id>]` or `[metrics.dora.<id>]`, no
  deployment was ever linked to that service in the graph. Nimbus read the deployment's `production` as `prod` and then
  looked for `prod` in the settings, where it says `production`. So a watcher for failed deployments of that service
  never fired, and an incident was not linked to the deployment before it. Settings that say `prod` (the default) worked. The four
  DORA metrics compare the names as written and were right; they do not change.
  Who must act: whoever has `production` in `deploy_environments` runs `nimbus index regraph` once, to link the
  deployments that are already in the index.
