# GitHub connector — quirks

Migrated from inline comments in `packages/gateway/src/connectors/github-*.ts` and the `github` connector in [nimbus-agent/nimbus-mcp-servers](https://github.com/nimbus-agent/nimbus-mcp-servers).

## Entries

### `mergeable_state` refresh policy: events-driven sync does not cover stale PRs

**Source:** `packages/gateway/src/connectors/github-sync/pr-row.ts` (`shouldRefreshMergeableState`) — added 2026-05-28
**Original comment (excerpt):** `NOTE: The github sync is currently events-driven (/users/{login}/events), not a list-pass over /repos/{owner}/{repo}/pulls. PullRequestEvent payloads populate mergeable_state whenever a PR is touched, but stale open PRs that haven't had activity in the events feed do not refresh. Driving this policy from a periodic refresh pass is deferred; the preflight calculator handles missing state via its unknown_mergeable_state gap branch.`

The GitHub sync handler reads the `/users/{login}/events` feed rather than paginating over all pull requests of each repo. The feed no longer carries `mergeable_state` (see the next entry): the value comes from the single pull request record, which is read after an event and when an open pull request is checked again. `shouldRefreshMergeableState` (a 24-hour thrash guard and a 7-day activity window) has no caller today. The preflight calculator handles a missing `mergeable_state` with an `unknown_mergeable_state` gap in the verdict; it does not assume a missing value means the pull request is conflict-free.

### Pull request events carry a number and links only

**Source:** `packages/gateway/src/connectors/github-sync/row-patch.ts`, `packages/gateway/src/connectors/github-sync/open-recheck.ts`, `packages/gateway/src/connectors/github-sync/stored-rows.ts` — added 2026-12-26

github.com sends pull requests in `PullRequestEvent` and `PullRequestReviewEvent` without a title, state, link, author or dates. The sync therefore:

- never writes such a payload as a record. It keeps every stored fact and takes only what the event says for certain: merged, closed, reopened, draft or ready for review. Then it reads the pull request's own record once, normally in the same sync;
- takes no older record over a newer one. The feed is served whole on every change, and GitHub's search can lag behind a merge by minutes;
- repairs pull requests that an earlier version stored as `PR #<n>` without a link, ten a minute. The token is only ever sent to the configured instance. A row without a link is repaired only when the other GitHub rows show that its repository is on that instance; in an index that has held two instances, some rows can stay as they are. A row id holds no host, so the same repository name and number on two instances is one row: the configured instance's record replaces it whole and takes nothing from it;
- checks open pull requests and issues again, because the feed holds only your own activity: every hour when they changed in the last week, otherwise every day, at most five a sync and only when the rate limiter has room. The time counts from the last read of the record itself (`record_read_at_ms`): the feed and the searches write the same rows and do not postpone it. A failed request changes nothing.

When GitHub answers that a pull request or issue is not there, or does not show it to your token, twice at least a day apart, one stored as open, or without a state, becomes `unknown`: it leaves the lists of open work and is not counted as merged or closed. One already stored as closed or merged keeps that state. The row is kept, and it recovers when GitHub mentions it again.

### Pull-request reviews

Reviews you leave on pull requests are indexed as their own items and linked to the
pull request in the relationship graph, so `nimbus expert` and `nimbus why` can
attribute review work.

Three limits are worth knowing:

- **Reviewing a pull request indexes that pull request**, including ones you did not
  author. This is what lets a review link to a titled PR rather than a bare id.
- This indexes **pull requests you reviewed**, not **who reviewed your pull
  requests** — the GitHub events feed reports your own activity.
- The events feed exposes only a recent, trailing window of activity (GitHub
  caps it at 300 events / 30 days), and a first successful sync does index
  whatever recent events fall inside that window — including ones created
  before the connector was installed. What is genuinely unrecoverable by
  syncing is anything **older than the retained events window**, or beyond
  the per-tick page cap below. This is a separate limit from that page cap —
  a different cause, and syncing more often does not help either one.
- The sync also fetches one un-paginated page of 100 events per tick from the
  events feed. A burst of more than 100 events between **any** two ticks —
  not only before the first sync — silently drops the overflow; the
  connector logs a saturation warning whenever a full page comes back. There
  is no history-recovery command today — syncing more often reduces exposure
  to this cap but does not eliminate it. A review deleted upstream also
  leaves its graph link in place.
