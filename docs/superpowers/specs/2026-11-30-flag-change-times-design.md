# Flag change times for Unleash, Split and Flagsmith — short design

Date: 2026-11-30. Roadmap row: Phase 7 § Rows, *Flag change times for Unleash, Split and Flagsmith* (owner ruling D8 follow-up). Approved by the owner in conversation 2026-11-30.

## Intent

`nimbus cost why` lists the bound LaunchDarkly flags whose last change falls in the period (slice 14). `unleash:`, `split:` and `flagsmith:` bindings parse but show a stated gap, because those three mappings record no change time. Record one, so all four services behave the same.

## Goals / non-goals / anti-goals

- Goal: each of the three mappings writes `metadata.updated_at` (epoch ms, or `null`), the field LaunchDarkly's mapping writes and `cost why` reads.
- Goal: `cost why` reads all four services the same way; the "recorded for LaunchDarkly only" gap goes.
- Goal: a bound flag with no recorded change time is counted in a `Gap:` line, never silently dropped.
- Non-goal: flag history (a table of changes), per-environment change times, flag views outside `cost why`.
- Anti-goal: Unleash's `lastSeenAt` (last *use*) or `createdAt` passed off as a change time. Anti-goal: hundreds of extra Unleash requests per sync for flags nothing reads.

## Approaches

1. **(Chosen)** The cheapest change-time source per vendor, written into the existing `feature_flag` item as `metadata.updated_at`. No schema change.
2. A flag-history table fed by event APIs: real history, but the index keeps none today, the row does not ask for it, and Flagsmith's audit log is empty on free self-hosted installs.
3. Unleash event history for every flag: makes the time visible everywhere, at one request per flag per sync (up to 2,000 per project). Rejected by the owner ruling below.

## Decisions (owner, 2026-11-30)

- **Unleash:** event history only for flags under an `unleash:` binding. Owner chose this over every flag.
- Docs checks (2026-11-30, primary sources):
  - Split: `GET /splits/ws/{ws}/environments/{env}` (`offset`, `limit` ≤ 50) returns definitions carrying `lastUpdateTime` (epoch ms); environments from `GET /environments/ws/{ws}`.
  - Flagsmith: `GET /api/v1/environments/?project={id}`, then `GET /api/v1/environments/{api_key}/featurestates/` (DRF page-number pagination, page size 10, `next`); each state carries `feature` (id) and `updated_at` (ISO). Flagsmith's source (`features/views.py`, `get_environment_flags_queryset`) serves the live environment-default states with feature versioning on or off; segment-override and identity-override changes are not in that list. Flagsmith calls the v1 feature-state routes "legacy"; a refused call leaves the time unknown.
  - Unleash: `GET /api/admin/events/{featureName}` → `{ events: [{ type, createdAt, environment? }] }`; feature names are unique per instance; ordering is unspecified, so take the newest.
  - GCP FOCUS export: still **Preview** (Pre-GA terms) on Google's setup page; that row stays open, nothing built.

## The design

- **Split:** per workspace, list environments, then page each environment's definitions; `updated_at` = latest `lastUpdateTime` across environments; `environments` = names of environments the split has a definition in.
- **Flagsmith:** per project, list environments, then page each environment's feature states; `updated_at` = latest `updated_at` across environments, keyed by feature id; `environments` = names of environments with a state for the feature. The brief states that segment and identity override changes are not included.
- **Unleash:** after a project's features are listed, for each flag under an `unleash:<project>` or `unleash:<project>:<flag>` binding (bindings read per sync from `[ci.service.*]` / `[metrics.dora.*]`), fetch its events; `updated_at` = newest `createdAt` among change events (allowlist in the plan; favourites, tags, links, stale markers and import/export are not changes). Capped per pass; past the cap, or on a failed call, `updated_at` is `null`.
- **`cost why`:** `selectFlags` reads all four services by binding; a second count names bound flags with no recorded change time; the LaunchDarkly-only gap is removed; the two existing gap sentences stay; a Flagsmith binding adds the override sentence.
- No schema change, IPC method, invariant, HITL type or egress row (sync GETs already go through `connectorFetch`).

## Left to the builder

Helper names inside each sync, fake-server fixtures, reclaiming lines in baselined files.
