- **2026-12-26: GitHub pull requests keep their title, link and dates, and closed work no longer stays "open" (gateway; no schema, invariant or IPC change).**
  What was wrong: GitHub's events feed now carries a pull request as a number and links only. The sync wrote that over the stored row, so pull requests became `PR #<n>` without a link or state, dated at the sync, and were never repaired. Pull requests and issues that somebody else merged or closed stayed open.
  What changed: such an event keeps every stored fact and adds only what it says for certain (merged, closed, reopened, draft); then the pull request's own record is read once. Events are applied oldest first, and an older record from the feed or a search no longer replaces a newer one.
  Damaged rows are repaired by themselves, up to ten a minute, only where the index shows that the repository is on the configured instance.
  Open pull requests and issues are checked again, every hour when changed in the last week and otherwise every day, at most five a sync and within the rate limit.
  Stated bounds: a record GitHub does not show to the token twice, at least a day apart, gets the state `unknown` and leaves the lists of open work; its row is kept. In an index that has held two instances, a damaged row can stay as it is.
  Who must act: nobody.
