- **2026-12-29: a night job can no longer run `ghost` or `conflicts` over all code symbols.**
  What changed: `sweep = "symbols"` in a `[[fleet.job]]` was made for these two agents. Both report on teammates only,
  and a sweep asks no teammate, so every brief of such a job was empty. The setting is now refused, like any other
  setting a job cannot have: `nimbus fleet status` names the job and the reason, and the other jobs run on. A sweep of
  either agent over `paths`, `services` or `terms` was refused before and now says why.
  Stated bounds: a job that names one `file` still asks teammates, as `nimbus ghost` and `nimbus conflicts` do. Briefs
  an old sweep wrote stay readable until they expire; the digest calls their sweep "unknown".
  Who must act: whoever has such a job can delete it, or give it one `file`.
