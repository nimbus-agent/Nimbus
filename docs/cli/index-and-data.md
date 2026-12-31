# The index and your data

Folders in the index, its health and rebuilds, the database file, export, import and deletion, and benchmarks. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## Index Maintenance

### `nimbus index add <path>`

Register a local git repository as a blame/index root without hand-editing `nimbus.toml`. The path is resolved to an absolute path and sent to the Gateway, which canonicalizes it, verifies it is an existing directory containing a `.git` entry, and persists it to `registered-roots.json`. The registered root is merged with the `[[filesystem.roots]]` TOML set on the next Gateway start (TOML wins on collision), at which point the git-commit, blame, and other filesystem syncables begin indexing it.

```bash
nimbus index add .
nimbus index add /path/to/repo
```

Output is `Registered blame root: <path>` for a new root, or `Already registered: <path>` if it was already present (idempotent).

### `nimbus index list` / `nimbus index remove <path>`

See and undo what `index add` registered. Both work on `registered-roots.json` in the config directory directly (no gateway needed): the gateway reads that file only when it starts, so a removal takes effect at the next `nimbus stop && nimbus start`, like an add does.

```bash
nimbus index list              # the registered roots, or "No registered roots."
nimbus index list --json       # { "roots": [ ... ] }
nimbus index remove /path/to/repo
```

`remove` accepts the path as you typed it or as `index add` printed it (a deleted folder is still removable) and fails with `No registered root matches <path>` when it is not registered. Roots declared as `[[filesystem.roots]]` in `nimbus.toml` are not in this file; edit the TOML to drop those.

**Security:** `filesystem.ensureRoot` is CLI-only — the `filesystem` namespace is in `FORBIDDEN_OVER_LAN` (invariant I5), so a remote peer can never register an indexing root on your machine. A path that is not an existing directory, or lacks a `.git` entry, is rejected (this structurally rejects roots like `C:\` or `/`).

### `nimbus index reembed`

Selectively re-embed indexed items to a target embedding model. Useful when switching between local MiniLM (384-dim, `vec_items_384`) and OpenAI `text-embedding-3-small` (1536-dim, `vec_items_1536`) — both tables can coexist; this command backfills missing chunks for a chosen model.

```bash
nimbus index reembed --model openai:text-embedding-3-small --item-type slack:message --dry-run
nimbus index reembed --model openai:text-embedding-3-small --service slack --yes
nimbus index reembed --model Xenova/all-MiniLM-L6-v2 --yes --json
```

**Flags:**

| Flag | Required | Description |
|---|---|---|
| `--model <id>` | yes | Target embedding model id. v1 values: `openai:text-embedding-3-small` (needs vault key `openai.api_key`) or `Xenova/all-MiniLM-L6-v2` (local, no key required). |
| `--item-type <key>` | no | Filter to one logical type. Accepts `"service:type"` (exact) or `"type"` alone. |
| `--service <name>` | no | Restrict to a single connector service. |
| `--limit N` | no | Cap the number of items to process. |
| `--batch-size N` | no | Items per batch; default 100, clamped to `1..256`. |
| `--dry-run` | no | Compute the candidate count and emit a `reembedDone` notification without writing. |
| `--yes` | yes (non-dry) | Confirmation gate; required for any non-`--dry-run` invocation. |
| `--json` | no | Suppress progress output; print the final summary as one JSON object. |

**Behaviour:** the CLI subscribes to `index.reembedProgress` / `index.reembedDone` / `index.reembedError` notifications, issues the `index.reembed` request, and streams progress lines (`progress: 50/200 (skipped 0)`) by default. Re-running is idempotent — items already embedded against the target model are skipped, so retrying after a transient API failure is safe.

**Exit codes:** `0` = run completed (any number of skips); operator re-runs to retry skipped items. `1` = fatal abort (vault key missing, unknown model, auth failure, Gateway down).

**Security:** `index.reembed` and `index.reembedCancel` are CLI-only — both methods are in `FORBIDDEN_OVER_LAN` (invariant I5) and absent from the Tauri renderer allowlist (invariant I7).

---

### `nimbus index health`

Index **quality** report — why query results are weak, before you conclude the product is. Read-only: one `index.health` call, no HITL, no writes.

```bash
nimbus index health
nimbus index health --stale-days 30
nimbus index health --json
```

**Flags:**

| Flag | Required | Description |
|---|---|---|
| `--stale-days N` | no | Age above which a connector counts as stale. Default **7**. A malformed or negative value is a hard error client-side, because `Number("")` is `0` and silently treating that as the threshold would mark the entire index stale. |
| `--all` | no | Also list connectors holding zero indexed items. Off by default: the gateway registers a `sync_state` row for **every** known connector at boot, so a real install has ~90 empty rows that bury the handful in use. The omission is always disclosed with a count, and `--json` is never filtered. |
| `--json` | no | The raw report, for machine consumption. Always complete — `--all` affects only the human render. |

**What it reports:**

- **Per-connector embedding coverage** — the share of that connector's items with at least one `embedding_chunk` row. An unembedded item is invisible to semantic search. This is genuinely per-connector; `diag.snapshot`'s `embeddingCoveragePercent` is a single global figure and cannot say *which* connector is uncovered.
- **Stale connectors**, with the reason distinguished: `threshold_exceeded` (synced, but longer ago than the threshold), `never_synced` (a `sync_state` row exists with no timestamp), and `no_sync_record` (items are indexed for a service with no `sync_state` row at all). Different causes, different fixes.
- **Item types with sparse metadata** — counts of items missing `url`, `modified_at` or `metadata`, per type.
- **A 0–100 confidence score**, `0.6 × embedding coverage + 0.4 × freshness`. Coverage is weighted higher because the two fail differently: an unembedded item cannot be retrieved at all, while a stale one is retrievable and merely out of date. Freshness is weighted by **items**, not by connector count, so nine empty fresh connectors cannot mask one stale connector holding everything.

**An empty index reports no score at all**, not zero — `confidence` is `null` with `confidenceUnavailableReason: "empty_index"`. Zero would read as a verdict on quality when the truth is that there is nothing yet to judge.

**Unknown sync state is treated as stale, never as fresh.** A connector with no sync record could be freshly synced or years cold; assuming the former would inflate the one number a user acts on.

**`nimbus doctor` integration:** doctor calls `index.health` separately (not via `diag.snapshot`, which the desktop polls — the report is several `GROUP BY` scans and does not belong on a polled path) and prints `[warn] Index confidence: N/100` below **60**. Exactly 60 passes. A gateway too old to serve the method leaves doctor silent rather than inventing a verdict.

**Exit codes:** `0` always for a successful report — it is a read command. Gateway-down surfaces as the usual connection error.

---

### `nimbus index rebody`

Re-fetch indexed **depth** for rows that are missing some of it. The full-body store (schema **V48**) lifted the 512-character cap to 16 KiB for `PROSE_HEAVY_TYPES`, but only for connectors that were migrated to pass a declared-full `body:` — existing rows synced before that migration (or by a connector that has not been migrated) are left with `item.body_complete = 0`: text that is genuinely gone from the local index and can only be recovered by re-fetching from the source API. `rebody` works by **clearing a connector's sync watermark** (`scheduler_state.cursor`) and letting the existing sync run from scratch, so a real run is real outbound API traffic against a live connector, not a local recompute.

Bodies were the first kind of depth, and are no longer the only one. A row is **recoverable** when its body is incomplete **or** its service's `metadata.meta_v` is below the version that service is required to carry — `REBODY_META_TARGETS` (a type-scoped list) in `packages/gateway/src/ipc/index-rebody-rpc/eligibility.ts`, today every row of `jira` and `linear` (the ticket-depth contract: issue type, normalized `status_category`, and the created/resolved/due timestamps) and of `pagerduty` (incident actor emails), plus — type-scoped — `pr` rows of `github`, `bitbucket` and `gitlab` (the canonical pull-request metadata contract) and `git_commit` rows of `filesystem` (the canonical commit metadata contract), each at version 1. `ci_run` rows are deliberately not listed: the CI syncs fetch only their most recent runs, so a rebody could never bring an older run up to date. The two reasons are reported **separately**, never summed: `pending`/`pendingBefore`/`pendingAfter` count missing bodies, `pendingMeta`/`pendingMetaBefore`/`pendingMetaAfter` count stale metadata. A row can be behind on both; they are two questions about the same rows, not a partition. A service with no entry in `REBODY_META_TARGETS` keeps body-only eligibility exactly as before.

```bash
nimbus index rebody --dry-run
nimbus index rebody --service slack --yes
nimbus index rebody --type issue --limit 3 --yes --json
nimbus index rebody --service jira --since 365 --yes
```

**Flags:**

| Flag | Required | Description |
|---|---|---|
| `--service <name>` | no | Restrict to a single connector service. |
| `--type <t>` | no | Restrict the dry-run candidate scan to one item `type` (does not itself limit which connector re-syncs — see Behaviour). |
| `--limit N` | no | Cap the number of connectors targeted by a real (non-dry) run; a malformed value is a hard error, not silently ignored, because it bounds how many connectors get an unbounded full-account network re-walk. |
| `--since <days>` | no | Widen the **cold-start** window a connector re-walks, for this run only. Honored by the connectors that read `SyncContext.historyFloorMs` — today `jira` and `linear`; **every other connector silently ignores it** and keeps its own `initialSyncDepthDays` (30). Like `--limit`, a malformed value is a hard error client-side, and a window reaching before 1970 is rejected by the gateway. Over 3650 days the CLI prints a typo warning but still honors the value. |
| `--dry-run` | no | Report per-service pending counts — missing bodies (`body_complete = 0`) and, separately, stale metadata — without clearing any watermark or making any network call. |
| `--yes` | yes (non-dry) | Confirmation gate; required for any non-`--dry-run` invocation. Omitting both `--dry-run` and `--yes` prints the planned action and exits without doing anything. |
| `--json` | no | Suppress progress/prose output; print the final summary as one JSON object. |

There is deliberately **no `--only-truncated` flag**. A sync fetches by page and time window, not by item id — no connector exposes a per-item fetch — so a flag that tried to target only the rows marked incomplete would suppress writes for already-complete items (free) while every API request still happened, saving zero rate-limit budget. It is not a planned follow-up; it is not implementable against the current connector contract.

**Behaviour:** invoking with **neither** `--dry-run` nor `--yes` makes **no IPC call at all** — it prints the planned flags (echoing `--service`/`--type`/`--limit`/`--since` if given) plus the same cost caveat shown below, then exits; it reports no pending counts, because it never asks the gateway for any. **`--dry-run`** does make the call (`{ ..., dryRun: true }`) and computes and returns the whole-index `pending` grouping by service (never scoped to `--service`/`--type` — those filters pick which connector(s) a real run targets, not which rows the summary counts) plus a `cannotImprove` list, without clearing any watermark or making any network call to a connector. Entries land in `cannotImprove` per item type against `REBODY_IMPROVABLE_TYPES` (`packages/gateway/src/ipc/index-rebody-rpc/eligibility.ts`) — the inclusion list of `service:type` pairs whose writer passes a declared-full `body:`, checked against connector source by a test so the list cannot drift. When a whole service has no improvable item types, `cannotImprove` names the service (e.g. `figma`); when only some of its item types cannot be improved, it names those `service:type` pairs (e.g. `outlook:event`, `jira:alert`, `zoom:meeting`, `google_drive:file`). Rows of the service `nimbus` (web clips, saved briefs) are made on this computer and no connector can fetch them again, so none of their types is listed and `cannotImprove` keeps naming `nimbus`. The `pending` counts remain grouped by service. An unmigrated or newly-added item type defaults to cannot-improve — an over-cautious warning, never a false promise. **`--yes`** (without `--dry-run`) runs for real: it clears the sync watermark for each targeted service (so a `forceSync` failure — rate limit, auth — still leaves the connector armed for its next scheduled tick, surfaced as a warning) and reports `pendingBefore`/`pendingAfter` plus `succeeded`/`failed` counts. An explicit `--service` (optionally narrowed by `--type`) is validated against the actual **recoverable** rows before anything is touched — a typo'd or unknown service, or a `--service`/`--type` combination with nothing recoverable **by body or by metadata version**, is rejected rather than silently spending API quota on a connector with nothing to recover.

**Cost is not proportional to the pending counts shown**, and the CLI prints this caveat on every dry run and every real run: most connectors resume from a bounded recent window even from a cleared watermark (e.g. Slack, Jira's cold-start JQL floor, or Confluence's cold-start CQL floor — the latter recovers roughly the last 30 days of page edits, not the whole wiki). Notion alone has no delta sync and re-walks the **entire** account regardless of how few items are actually pending — for it, `rebody` can be tens of thousands of requests to recover bodies for a handful of rows.

**`--since` and that bounded window.** The 30-day cold-start floor is exactly what makes a Jira or Linear backfill useless without `--since`: clearing the watermark re-walks only the last 30 days, so closed historical tickets are never revisited and their metadata stays stale forever. `--since <days>` hands the scheduler a one-shot absolute floor (epoch ms) that the connector uses **in place of** its own 30-day default — but only on a **cold start**. An established cursor is always more recent and always wins, so the floor cannot cause a re-walk on subsequent scheduled ticks. The floor is held **in gateway memory only** and is consumed by the first run that completes: a restart drops it (the safe direction — ask again rather than silently re-walking history forever), while a run that failed without advancing its watermark keeps it for the retry. When a real run with `--since` reports failed services, the CLI says both halves of this out loud.

**Exit codes:** `0` = run completed (dry or real, any number of per-service failures — see `failedServices` in `--json` output). `1` = fatal abort (malformed params, Gateway down).

---

### `nimbus index regraph`

**After the Phase 10 IC2 upgrade** the gateway runs a one-shot re-graph of deployments, incidents, error issues and data-quality tests at its first boot (a marker the V96 migration leaves; an unreadable `nimbus.toml` keeps the marker). Run this command yourself after editing the [service bindings](./on-call.md#nimbus-oncall): the resolver is built at boot.

Re-run the graph populator over every indexed item via `index.regraph`. Needed because a populator change only reaches existing rows when they next re-sync, and historical items may never re-sync. Threads the same service-identity resolver the live sync path uses, so `correlates_with` edges between resolver-bound deployments/incidents survive the backfill instead of being cleared. Idempotent — safe to re-run.

```bash
nimbus index regraph
nimbus index regraph --json
```

**Options:**

| Flag | Description |
|---|---|
| `--json` | Machine-readable JSON output (otherwise a one-line summary) |

**Output:** `regraph: scanned <n>, graphed <n>, skipped <n>` — `graphed` counts only items that actually wrote graph rows (not every item dispatched); `skipped > 0` prints a `WARN` to stderr pointing at the gateway log for per-item errors.

**Read-only relative to connectors:** no live API call — it re-derives graph edges from data already in the local index. It does write to the local database (`graph_entity` / `graph_relation`); no HITL.

---

## Database

### `nimbus db verify`

Run non-destructive integrity checks on the local index. Safe to run at any time.

```bash
nimbus db verify
nimbus db verify --json
nimbus db verify --json | jq -r '.findings[] | select(.status == "fail") | .label'
```

**Checks:** SQLite `integrity_check`, FTS5 consistency, `vec_items_384` rowid alignment, orphaned sync tokens, schema version match, foreign key integrity.

**Exit codes:** `0` = all pass, `1` = at least one finding. `--json` does not change them.

**`--json` shape.** `{ clean: boolean, findings: [{ label, status: "ok" | "fail", detail? }], exitCode: number }`. The gateway's pre-rendered human report is dropped, not embedded; `exitCode` is both reported in the document and applied to the process.

---

### `nimbus db repair`

Run targeted recovery actions for any findings reported by `nimbus db verify`. Writes a structured repair report to the audit log. `--yes` is **mandatory**, not a confirmation skip: there is no interactive prompt, and without the flag the command exits with `Usage: nimbus db repair --yes` — including under `--json`, which emits nothing in that case.

```bash
nimbus db repair --yes
nimbus db repair --yes --json
```

**`--json` shape.** The structured repair report: `{ outcomes: [{ action, status: "applied" | "skipped" | "error", detail? }], repairedAt: string }`, where `action` is one of `vec_orphan_delete` / `fts5_rebuild` / `orphaned_sync_tokens_delete` / `foreign_key_cascade_delete` and `repairedAt` is an ISO timestamp. The pre-rendered human report is dropped, not embedded.

**Repair actions:** Delete vec rows that belong to no item and no saved conversation (when there were any, every connector then reads its source again from the start, which can take a while and uses its API quota; indexed items stay), detach conversation entries that had lost their vector (their text stays, but they are not found by meaning any more), FTS5 rebuild, delete unrecoverable rows, remove orphaned sync tokens.

---

### `nimbus db snapshot`

Create a manual snapshot of the local index database.

```bash
nimbus db snapshot
```

The command takes no arguments and prints the path of the snapshot it wrote. Snapshots are stored under `<dataDir>/snapshots/`, named `nimbus-<epoch-ms>.db.gz`. (`<dataDir>/backups/` is a different directory — it holds the automatic pre-migration backups listed by `nimbus db backups list`.)

---

### `nimbus db compact`

Gives the empty space inside `nimbus.db` back to the disk. Nimbus reuses that space by itself, so this is only for getting disk space back, for example after you removed a large connector. Nothing in the index changes.

```bash
nimbus stop
nimbus db compact
```

The Gateway must be stopped; the command refuses while one runs. It needs free disk space of about three times the used size of the database, and says how much when there is too little. A database of 2.5 GB took 21 seconds on a Windows computer with an SSD.

### `nimbus db restore <snapshot>`

Restore the index from a snapshot. The Gateway must be stopped first — the command refuses to run while a live Gateway process is detected. `<snapshot>` is a `.db.gz` **path**, resolved relative to the current directory and not looked up inside the snapshots directory, so paste the path column from `nimbus db snapshots list`. The current `nimbus.db` and the files beside it are kept in `<dataDir>/backups/nimbus-pre-restore-<time>.db*`; delete them when you no longer need them. `--yes` is required to actually replace `nimbus.db`: without it the command prints the exact `--yes` invocation and exits `0` having changed nothing.

```bash
nimbus stop
nimbus db snapshots list
nimbus db restore <dataDir>/snapshots/nimbus-1776249000000.db.gz --yes
```

---

### `nimbus db snapshots list` / `nimbus db backups list`

List available snapshots and pre-migration backups.

```bash
nimbus db snapshots list
nimbus db backups list
```

---

### `nimbus db snapshots prune`

Delete old snapshots, keeping the most recent `--keep-last N` (default 7, clamped to 1–100). `--yes` is mandatory — without it the command exits with the usage line, and there is no interactive prompt. There is no `nimbus db prune`; it exits with `Unknown db subcommand: prune`. Pre-migration backups (`nimbus db backups list`) are not touched.

```bash
nimbus db snapshots prune --yes
nimbus db snapshots prune --yes --keep-last 10
```

---

## Data Sovereignty

Nimbus stores all your indexed data and credentials locally. The `nimbus data` family lets you take a portable, encrypted backup of that state, restore it on another machine, or perform a service-scoped GDPR deletion. **Your settings are not in a bundle**: `nimbus.toml` and the `nimbus.<profile>.toml` files stay behind, and both commands say so with the folder to copy them from or to. Bundles are protected by an Argon2id-derived key envelope; a 24-word BIP39 recovery seed is generated once and shown only at export time.

### `nimbus data export`

Create an encrypted, portable backup of the local index, the audit log, and (where supported) Vault credential references.

```bash
nimbus data export --output ./nimbus-2026-04-30.tar.gz              # asks for the passphrase twice, input hidden
nimbus data export --output ./meta-only.tar.gz --no-index
printf '%s' "$PASSPHRASE" | nimbus data export --output ./n.tar.gz --yes   # a script: passphrase on stdin
```

**Required flags:**

| Flag | Description |
|---|---|
| `--output <path>` | Destination `.tar.gz`. Overwrites without prompting. A relative path is resolved against the current folder. |

**The passphrase.** The archive key is derived from it (Argon2id). Choose a long one: there is no recovery if you lose both it and the recovery seed. Leave `--passphrase` out and the command asks for it twice at a terminal, input hidden; the two must match, and a blank one or a cancelled prompt writes nothing. When stdin is not a terminal the passphrase is read from stdin (one trailing line ending is dropped). Nothing is left to answer the approval then, so that form needs `--yes` or `--script-consent-source`, and is refused before the passphrase is read without one.

**Optional flags:**

| Flag | Description |
|---|---|
| `--passphrase <pw>` | The passphrase as an argument. It still works, and prints a warning: a value on the command line is kept in shell history and shown in the process list. |
| `--no-index` | Skip the SQLite index; export only credential references and audit log. Smaller bundle, faster restore. |

The index travels as `index.db.enc`: a consistent copy, compressed and encrypted under the same key as the credentials, so the passphrase or the recovery seed opens it. A plaintext copy exists only during the export, in a private folder under the data folder, and is removed when it ends. A bundle written before 2026-12-12 holds no index, whatever its manifest says.

A secret this build cannot read (macOS, saved by a different Nimbus build) is left out of the bundle, and the CLI prints `warning: <n> secret(s) were left out of this export because this build cannot read them: <keys>.` on stderr, then `Run nimbus doctor for the command that replaces each one, then export again.` A gateway that does not report the field prints nothing. The desktop app's export (Settings → Data) shows the same names and remedy on its last step (since 2026-12-20, #2348).

On first export, the Gateway generates a 24-word BIP39 recovery seed and prints it once. **Store it offline.** Subsequent exports reuse the same seed (it is bound to the Gateway, not to a single bundle), so either the passphrase *or* the seed can decrypt any bundle from this Gateway.

---

### `nimbus data import <bundle>`

Restore a previously exported bundle into a running gateway. Nimbus asks for your approval first, because the import replaces stored credentials; `--yes` answers it, and only you can, never a delegate. A declined import changes nothing and exits 1. The credentials are restored at once. The bundle's index is decrypted and checked before any credential is written, then staged; it replaces the current index when the gateway next starts, and the current one is kept under `<data folder>/backups/nimbus-pre-restore-<time>.db`. The CLI says so and tells you to run `nimbus stop`, then `nimbus start`; the desktop app's import restarts its own gateway itself when no approval is pending. If any step fails, nothing is staged and each credential the import replaced is put back. A bundle with no index restores credentials only.

```bash
nimbus data import ./nimbus-2026-04-30.tar.gz                       # asks for the passphrase, input hidden
nimbus data import ./nimbus-2026-04-30.tar.gz --recovery-seed "word1 word2 ... word12"
```

With neither flag the command asks for the passphrase once at a terminal (input hidden), or reads it from stdin when stdin is not a terminal, under the same rule as the export: a piped passphrase needs `--yes` or `--script-consent-source`. `--passphrase <pw>` still works and prints the same warning as on export. Provide **either** a passphrase or `--recovery-seed`, not both; with the seed nobody is asked for a passphrase. `--passphrase` or `--recovery-seed` with no value after it is a usage error, on export too, and nothing is asked or read; a passphrase may start with `--` as long as it is not one of the command's own flags. The output reports the count of credentials restored and a count of OAuth entries that may need re-authentication on the next sync (refresh tokens that were rotated upstream since the export).

**Version-compatibility note:** A bundle from a Gateway with a higher schema version cannot be imported into an older Gateway. Upgrade the target Gateway first.

---

### `nimbus data delete --service <name>`

Service-scoped GDPR deletion. Removes the service's items with their embeddings and history, the people no other service knows, the graph nodes that only this service led to, its sync position and its Vault credentials. It erases the one service it names: after `--service github` the workflow runs stay until `--service github_actions` is given too. The connector stays registered; its next sync starts from the beginning. The audit log keeps its entries, and what was derived from the items (glossary, decisions, session memory), shares, snapshots and backups stay too. Irreversible.

```bash
nimbus data delete --service slack --dry-run     # Preview only — no changes
nimbus data delete --service slack --yes         # Execute — required for non-interactive
```

**Flags:**

| Flag | Description |
|---|---|
| `--service <name>` | Connector to purge (`github`, `slack`, `google_drive`, …) |
| `--dry-run` | Print the preflight (item count, item-history row count, incident records and pushed briefs that cite the service, for `blame` and `filesystem` the blame lines, the records of people no other service knows, vault entry count) and exit |
| `--yes` | Required to execute the deletion (the CLI is non-interactive) |

A name that is no connector and has nothing stored under it is refused (exit code 1), so a misspelled service never reads as deleted.

The preflight is always printed, even with `--yes`. The audit log records the approval of the deletion and the service's name, not the counts.

`git_blame_line` rows carry no service (a repository can be blamed by the `blame` connector, the filesystem roots and `nimbus why`), so deleting `blame` or `filesystem` erases the whole blame cache and who owns which file, which was worked out from it; the next sync rebuilds both.

---

## Performance Benchmarking

### `nimbus bench`

Run the perf harness against one or all measurement surfaces. Surfaces are pre-defined synthetic workloads (intent classification, sync throughput, query latency, etc.) that produce comparable numbers across runs and machines.

The harness runs the gateway's TypeScript bench runner, so it needs a source checkout: from the repository root, `bun packages/cli/src/index.ts bench <flags>`. The released (compiled) `nimbus` does not carry the runner; there `nimbus bench` says so and exits 1. A run that launches the desktop app (`--surface S3`, `--surface S5` or `--all`) stops the gateway the app started, through `nimbus stop`, when no gateway was running before the bench; a gateway already running is left alone.

```bash
nimbus bench --surface S2-a --runs 5 --reference     # Reference run — interactive protocol confirm
nimbus bench --surface S2-a --runs 5 --gha           # CI run — auto-tag with platform
nimbus bench --all --gha --corpus medium             # Every registered surface
```

**Required (one of):**

| Flag | Description |
|---|---|
| `--surface <id>` | A registered surface id. Shipped in v0.1.0: `S1`, `S2-a`/`-b`/`-c`, `S3`, `S4`, `S5`, `S6-drive`/`-gmail`/`-github`, `S7-a`/`-b`/`-c`, `S8-l<L>-b<B>` (12-cell embedding cross-product), `S9`, `S10`, `S11-a`/`-b`. See `packages/gateway/src/perf/surfaces/` and `SURFACE_REGISTRY` in `packages/gateway/src/perf/bench-cli.ts` for the canonical list. |
| `--all` | Run every registered surface back-to-back |

**Tagging (one of, required):**

| Flag | Description |
|---|---|
| `--reference` | Tag the run as `reference-m1air`. Interactive protocol confirmation is required by default — see [`docs/perf/reference-runner-setup.md`](../perf/reference-runner-setup.md) |
| `--protocol-confirmed` | Non-interactive equivalent for CI dispatch from `.github/workflows/_perf-reference.yml`. Do not pass this from a developer machine — the protocol gate exists to catch dirty environments before the number lands in `history.jsonl` |
| `--gha` | Tag as `gha-<os>` (auto-derived from `process.platform`) |

**Optional:**

| Flag | Description |
|---|---|
| `--corpus <tier>` | `small` *(default)* / `medium` / `large` — fixture size |
| `--runs <N>` | Per-surface invocations (default: 5) |
| `--history <path>` | `history.jsonl` override — defaults to `packages/gateway/src/perf/history.jsonl` |
| `--fixture-cache <p>` | Fixture cache directory override |

The harness writes a structured `HistoryLine` per surface/run to `history.jsonl`. Surface implementations live under `packages/gateway/src/perf/surfaces/`; the bench runner is `packages/gateway/src/perf/bench-runner.ts`. The surface table and SLO thresholds live in [`docs/perf/slo.md`](../perf/slo.md) + [`docs/perf/baseline.md`](../perf/baseline.md).

**Desktop surfaces S3 and S5** (Phase 9 slice 5c-2) measure a built desktop app, so they need `NIMBUS_BENCH_DESKTOP_APP` set to the app's executable; without it both are skipped as stubs, and the reason says what to set. The bench starts the app five times per run with `NIMBUS_BENCH=1`: S3 is the wall time from launch to the dashboard's `[desktop] first-paint` marker, S5 the HITL popup's own open-to-paint time over a synthetic request (`--bench-hitl-popup`). Quit any running Nimbus app first: a second launch hands over to the running one and exits, which the bench reports as a failure. Both are `gateClass: trend`, because no PR leg builds the app.

```bash
NIMBUS_BENCH_DESKTOP_APP="/Applications/Nimbus.app/Contents/MacOS/nimbus-desktop" nimbus bench --surface S3 --gha
```
