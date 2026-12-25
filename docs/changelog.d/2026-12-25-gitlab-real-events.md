- **2026-12-25: GitLab activity is indexed (gateway only; no schema, invariant or IPC change).**
  What changed: a GitLab event names its project only by `project_id`, and the sync waited for a field GitLab
  never sends, so on a real account no issue and no event-fed merge request was ever stored. The path is now
  read once per project and sync (`GET /projects/:id`); a project answering 403 or 404 is skipped, and any other
  failure fails the sync so its position cannot pass the event. GitLab's `after` filter works in whole days, so
  the sync asks from two days earlier and drops what it has seen: events later on the same day are no longer lost.
  An empty page that names a next page is followed. An event that appears up to ten minutes late is still stored,
  each one once, and an event older than what a row already holds never replaces it.
  A connected account reads its last 30 days again once (sync cursor version 3).
  A merge request that left your open list is read once more, so one that somebody else merged or closed no longer
  stays `open`. Issues store `state` (`open` or `closed`). Merge requests and issues are found by the address the
  browser shows. A refused token (401) marks the connector `unauthenticated`, not `degraded`. The item count of a
  sync includes the merge requests the review pass wrote.
  Stated bounds: the feed holds your own activity only, and an issue somebody else closes keeps its stored state.
  Who must act: nobody.
