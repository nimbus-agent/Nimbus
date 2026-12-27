- **2026-12-26: GitHub Actions keeps your runs, not everybody's (gateway and docs; no schema, invariant or IPC change).**
  What changed: Nimbus stored every workflow run of every repository it knew, so one pull request in a
  busy public project brought in all of that project's runs. It now keeps all runs of repositories you
  can write to, that you own, or that you name in the config, in a service or in the Backstage catalog.
  In any other project it keeps only the runs of your own pull requests, and looks for new ones every
  ten minutes. Runs of other people's work that are already stored in such a project are removed once,
  a little in each sync, from the local database only; nothing on GitHub changes.
  A stored run that had not ended when it left the list of newest runs stayed "running" for ever. It
  is now asked for again until it ends, less often the older it is, at most 25 runs every five minutes;
  a run that GitHub has deleted is removed.
  Stated bounds: nothing is removed where GitHub does not clearly say that you cannot write to the
  repository, where it shows you as a member or collaborator on one of your recent pull requests, where
  you have more than 1,000 pull requests, or while the config cannot be read. With a fine-grained token,
  or a classic one that may not write, Nimbus also needs at least one pull request of yours there. A
  stored run on a branch with the same name as one of yours stays. The database file
  does not get smaller: SQLite uses the freed space for new rows, and Nimbus does not run `VACUUM`.
  Who must act: only someone who wants all runs of a project they cannot write to. Add it to
  `watch_repos` under `[github]` before you update (its dependency-bot pull requests are then read as
  well); removed runs do not come back.
