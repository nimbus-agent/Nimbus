- **2026-12-28: `nimbus connector remove` and `nimbus data delete` erase the same things (no schema change; static D24 rule `service-erasure`).**
  What changed: each kept its own list of what to delete, and each missed something. `nimbus data delete` left the
  names of people, repositories and items in the graph and in the people list; it now deletes the people no other
  service knows, and the graph nodes that only that service led to. It also left the connector's position, so a later
  sign-in started after everything that had been deleted; the next sync now starts from the beginning. `nimbus
  connector remove` left the commit authors' names and emails that the `blame` and `filesystem` connectors store, and
  it deleted people whom another service still knows (a PagerDuty incident was assigned to them, or they have an
  account there); it now keeps those. Both left in the graph: the commit titles, folder paths, file, function and
  package names of `filesystem`, who owns which file, the table names of a warehouse connector, and the name of
  someone who had only reviewed. Removing a connector with more than about 250,000 items failed with "too many SQL
  variables" and removed nothing; that works now. The preview of `nimbus data delete` and the desktop dialog say how
  many records of people go.
  Both ways now go through `index/service-erasure.ts`.
  Also fixed: after a removal, the sync of another service could stop with `UNIQUE constraint failed: person.id`,
  because a person who stayed had lost the account they were first known by (removing Jira did this to Confluence,
  which names people by the same account). The account now stays while another service uses it, and a person met again
  under what they were first known by is found again.
  Stated bounds: what was derived from the items (glossary, decisions, session memory), the audit log, shares,
  snapshots and backups are not erased, as before. A sync that is running while `nimbus data delete` works can still
  store what it had read. `nimbus data delete` erases the one service it names: with `--service github` the workflow
  runs stay until `--service github_actions` is given too, while `nimbus connector remove github` takes both.
  Who must act: nobody. To clear what an earlier removal of `blame` or `filesystem` left, run `nimbus data delete
  --service blame`.
