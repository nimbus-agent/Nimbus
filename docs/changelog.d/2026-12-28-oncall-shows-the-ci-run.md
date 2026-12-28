- **2026-12-28: the on-call report shows the CI run behind a deployment.**
  What changed: the CI section of `nimbus oncall` had been empty since it shipped. It looked for a
  link that nothing ever wrote, while the incident records already found the run through another one.
  A deployment that was reported with a short commit id (the documents' own example is one) also
  found no pull request, in `nimbus oncall` and in `nimbus cost why`. All three now ask one lookup,
  `packages/gateway/src/agents/_lib/deployment-links.ts`. When a deployment was found but not its CI
  run, the report's `## Gaps` says why. An incident record no longer calls a run "not reported" when
  the deployment names one that is not in the index, and its data freshness no longer lists
  `github-actions` as "not connected": that is the name a deployment is reported with, the connector
  is `github_actions`. `nimbus demo` links its data the way a real gateway does, so the page it
  shows now has the CI run and the earlier incidents of the service; it used to say there were none.
  The README of the GitHub action says what `run-id` and `job-id` do, and its example sends both.
  Stated bounds: a CI run is found only for a deployment that was reported with its run id, and only
  on GitHub Actions, GitLab and CircleCI. A pull request is found only on GitHub. A short commit id
  that fits two merges finds no pull request.
  Who must act: whoever reports deployments without a run id and wants the CI result in the report:
  add `--run-id`, or `run-id` in the GitHub action, and a `job-id` when one run deploys several
  services or environments.
