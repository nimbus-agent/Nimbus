- **2026-12-25: a repository of the same name on GitHub and GitLab is no longer one repository (gateway and CLI text; no schema, invariant or IPC change).**
  What changed: `nimbus changelog --service`, the DORA metrics, the deploy preflight and the binding of merge
  requests to services now match a configured `repos` entry only on that entry's own host.
  `nimbus catchup --service` with a name that is no indexed source says so and lists the sources.
  `nimbus standup`, `nimbus oncall` and the other personal briefs also recognise you by the account the GitHub
  connector is signed in with (after `[user] me_person_id` and `git config user.email`).
  The `nimbus expert` hint names the real setting, `git_aware`.
  Stated bounds: a Vercel deployment records no host for its repository, so it still matches by name.
  Who must act: nobody.
