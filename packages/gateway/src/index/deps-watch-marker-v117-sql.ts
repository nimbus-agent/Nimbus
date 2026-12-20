/**
 * V117 - the deps-watch marker (Phase 12, Application Security, slice 8, ruling W1).
 *
 * One row per open dependency-bot PR the deps-watch pass evaluated, keyed by the PR's `item.id`. `to_key` is the PR's
 * bumps as `${package}\t${to}` pairs in bump order joined by `\n`: a PR whose `to_key` changes (a Renovate rebase that
 * moves a version or swaps a package) is evaluated again. `score` is the PR's risk score, NULL when it was unknown (an
 * unknown score never alerts). `alerted` is decided once, at evaluation, against `[deps] watch_threshold`. `first_run`
 * marks the markers of the pass that found the table empty. `summary_json` (alerted markers only, at most 4 KiB) holds
 * what the morning briefing renders without scoring again.
 *
 * No foreign key (V116's precedent): the item-store delete paths delete the marker with its item, through
 * `index/deps-watch-marker-delete.ts`. The one module that inserts or updates a marker is
 * `agents/_lib/deps-watch-store.ts`.
 */
export const DEPS_WATCH_MARKER_V117_SQL = `CREATE TABLE IF NOT EXISTS deps_watch_marker (
  item_id         TEXT PRIMARY KEY,
  to_key          TEXT NOT NULL,
  evaluated_at_ms INTEGER NOT NULL,
  score           REAL,
  alerted         INTEGER NOT NULL CHECK (alerted IN (0,1)),
  first_run       INTEGER NOT NULL CHECK (first_run IN (0,1)),
  summary_json    TEXT
)`;

export const DEPS_WATCH_MARKER_V117_DESCRIPTION = "deps-watch marker (Phase 12)";
