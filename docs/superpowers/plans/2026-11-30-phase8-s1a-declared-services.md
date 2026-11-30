# Phase 8 S1a — Declared Services as Items: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every service declared in `nimbus.toml` becomes a searchable `service` item and has a canonical graph node, linked to the Sentry and OpenAPI service nodes that already exist for it.

**Architecture:** A new `servicecatalog/` module projects `ServiceConfig[]` into (a) one `item` row per service (`service: "nimbus"`, `type: "service"`, `externalId: service:<id>`) and (b) the `catalog` namespace of the existing co-owned graph entity `service:<id>` (the ownership pass writes the `ownership` namespace of the same node). A debounced refresher runs the projection at boot and after every sync cycle. Gateway only; no migration, no IPC, no CLI (those are S1d).

**Tech Stack:** Bun, TypeScript strict, `bun:sqlite`, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S1 (S1a, Graph). Read it first.

## Global Constraints

- Branch `dev/asaf/phase8-s1a` off `origin/main` (NOT the design branch); worktree `.claude/worktrees/phase8-s1a`, `bun install`, build the sandbox helper per `fresh-worktree` memory. The spec and this plan never land on `main`.
- Every SQLite write through `dbRun`/`dbExec`/`dbStmtRun` or an existing helper that uses them (I14). Use `upsertIndexedItem`, `deleteItemByPrimaryKey`, `upsertGraphEntityNamespaced`, `upsertGraphRelation`.
- `graph_relation.type` is FK-constrained: use only the existing `belongs_to`. Do NOT add a relation type or a migration (schema stays V110).
- Never write a JSON `null` inside a graph namespace (`json_patch` deletes it). Omit the key instead.
- New files < 500 lines. `platform/assemble/scheduler-mesh.ts` is 495 lines and NOT in the size baseline: it must stay ≤ 499. `platform/assemble.ts` and `ownership/ownership-pass.ts` are baselined and must not grow.
- No `any`; `path.join` for paths; DI over `mock.module`.
- `ServiceConfig` stays the only source of truth for every existing consumer; the projection is never read back into config.

## Review Focus

1. **Malformed `nimbus.toml`** — the loader throws; the projection must NOT treat that as "zero services" and delete every `service` item. Expected: no writes at all, a warning logged. (Task 3 test.)
2. **Ownership and catalog writing the same node** — a catalog write must leave the `ownership` namespace (owner counts) intact and vice versa. (Task 1 test.)
3. **Unchanged config on every sync** — re-projecting identical config must not rewrite rows (no `modified_at` churn, no re-embedding). (Task 1 test.)
4. **Sentry/OpenAPI node not indexed yet** — a binding whose node does not exist yet gets no stub; the link appears on a later pass once the node exists. (Task 1 test.)
5. **Service removed, then re-added** — removal deletes the item and marks the node `declared: false`; re-adding restores both. (Task 2 test.)

---

### Task 1: Projection of declared services

**Files:**
- Modify: `packages/gateway/src/graph/relationship-graph.ts:87` — `EntityMetadataWriter` gains `"catalog"`.
- Create: `packages/gateway/src/servicecatalog/declared-projection.ts`
- Test: `packages/gateway/src/servicecatalog/declared-projection.test.ts`

**Interfaces:**
- Consumes: `ServiceConfig` (`metrics/dora-config.ts`), `upsertIndexedItem`, `itemPrimaryKey` (`index/item-store.ts`), `upsertGraphEntityNamespaced`, `upsertGraphRelation`, `readEntityMetadata`, `deterministicGraphEntityId` (`graph/relationship-graph.ts`).
- Produces:
  - `export const SERVICE_ITEM_TYPE = "service"`
  - `export function serviceExternalId(serviceId: string): string` → `` `service:${serviceId}` ``
  - `export interface ProjectionSummary { readonly written: number; readonly unchanged: number; readonly removed: number; readonly linked: number }`
  - `export function projectDeclaredServices(db: Database, configs: readonly ServiceConfig[], nowMs: number): ProjectionSummary` (Task 2 adds the `removed` behaviour; Task 1 returns `removed: 0`).

Item shape (pinned):
- `service: "nimbus"`, `type: "service"`, `externalId: service:<id>`, `title: <id>`, `url: null`.
- `body`: one line per non-empty binding, in this order, so FTS finds a service by any bound name: `Service <id>`, `Repos: <provider>:<providerId>, …`, `PagerDuty: …`, `Sentry: …`, `Argo CD: …`, `Feature flags: <service>:<project>[:<flag>], …`, `JSM tags: …`, `Data models: …`, `Depends on: …`, `Chat aliases: …`.
- `metadata`: `{ source: "nimbus.toml", repos: string[] (urns), pagerduty_services, sentry_projects, argocd_apps, feature_flags: string[], jsm_alert_tags, data_models, depends_on, chat_aliases, content_hash: string }`; `content_hash` = SHA-256 hex of the JSON of every other metadata field, serialised with keys in sorted order (arrays keep their config order).
- `modifiedAt` and `syncedAt` = `nowMs` when written.

Graph shape (pinned):
- `upsertGraphEntityNamespaced(db, { type: "service", externalId: service:<id>, label: <id>, service: "nimbus", writer: "catalog", metadata: { declared: true, sources: ["nimbus.toml"] } })`.
- For each `sentryProjects` slug: if the entity `(service, "sentry:<slug>")` exists, `upsertGraphRelation(db, <sentryNode>, <catalogNode>, "belongs_to", nowMs)`. If `(service, "openapi:service:<id>")` exists, link it the same way. Never create a stub node. `linked` counts every link asserted this call whose source node exists (re-assertions included), not only newly inserted edges.

- [ ] **Step 1: Write the failing tests** in `declared-projection.test.ts`, on an in-memory DB migrated with `runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION)` (the setup `ownership/ownership-pass.test.ts` ~L177 uses):
  - `projects one service item per config` — two configs (`payments` with repo `github:acme/pay` and sentry `pay-api`; `search` with no bindings) → `item` rows `nimbus:service:payments`-keyed via `itemPrimaryKey("nimbus","service:payments")`, `type = 'service'`, body contains `Repos: github:acme/pay` and `Sentry: pay-api`; summary `{ written: 2, unchanged: 0, removed: 0 }`.
  - `writes the catalog namespace on service:<id>` — `readEntityMetadata(row.metadata, "catalog")` equals `{ declared: true, sources: ["nimbus.toml"] }`.
  - `keeps the ownership namespace` — pre-insert the node with writer `ownership`, metadata `{ owners: 3 }`; after projection `readEntityMetadata(..., "ownership")` still equals `{ owners: 3 }`.
  - `identical config is a no-op` — project twice with the same `nowMs + 1000` on the second call → second summary `{ written: 0, unchanged: 2 }`, item `modified_at` unchanged.
  - `changed binding rewrites` — second call adds a PagerDuty id → `written: 1`, new `modified_at`.
  - `links existing sentry and openapi nodes, never stubs` — first call with no `sentry:pay-api` node → `linked: 0` and no `graph_entity` with that external id; insert the node (writer `symbols`), call again → `graphRelationExists(db, sentryNode, catalogNode, "belongs_to")` is true, `linked: 1`.

- [ ] **Step 2: Run to confirm failure**

Run: `bun test packages/gateway/src/servicecatalog/declared-projection.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement** `"catalog"` in `EntityMetadataWriter`, then `projectDeclaredServices` and helpers in `declared-projection.ts`. Unchanged-detection: read the stored item's `metadata.content_hash` by primary key and skip the item upsert when equal (still re-assert the graph namespace and links — both are idempotent and cheap). Wrap the whole projection in one synchronous `db.transaction(() => …)()` (the idiom `ownership/ownership-pass.ts` ~L834 uses).

- [ ] **Step 4: Run to confirm pass** — same command; Expected: all PASS. Also `bun run typecheck` → no errors (the widened writer union must not break any exhaustive switch).

- [ ] **Step 5: Commit** — `feat(gateway): project declared nimbus.toml services into service items (Phase 8 S1a)`

---

### Task 2: Reconcile removed services

**Files:**
- Modify: `packages/gateway/src/servicecatalog/declared-projection.ts`
- Test: `packages/gateway/src/servicecatalog/declared-projection.test.ts`

**Interfaces:**
- Consumes: Task 1; `deleteItemByPrimaryKey` (`index/item-store.ts`).
- Produces: `projectDeclaredServices` now also reports `removed`.

- [ ] **Step 1: Write the failing tests**
  - `removes a service no longer declared` — project `[payments, search]`, then `[payments]` → summary `removed: 1`; no `item` row for `service:search`; the `service:search` graph node still exists (the ownership pass may own it) with catalog namespace `{ declared: false, sources: [] }`.
  - `re-adding restores` — then project `[payments, search]` again → item back, catalog namespace `{ declared: true, sources: ["nimbus.toml"] }`.
  - `does not touch other nimbus items` — a `nimbus` `glossary_term` item survives every call.

- [ ] **Step 2: Run to confirm failure** — `bun test packages/gateway/src/servicecatalog/declared-projection.test.ts`; Expected: the three new tests FAIL.

- [ ] **Step 3: Implement** — select `id, external_id FROM item WHERE service = 'nimbus' AND type = 'service'`; for each whose id is not in the current set, `deleteItemByPrimaryKey(db, id, nowMs)` and rewrite the node's catalog namespace to `{ declared: false, sources: [] }`. Same transaction as Task 1.

- [ ] **Step 4: Run to confirm pass** — same command; all PASS.

- [ ] **Step 5: Commit** — `feat(gateway): drop service items for services removed from nimbus.toml (Phase 8 S1a)`

---

### Task 3: Refresher and gateway wiring

**Files:**
- Create: `packages/gateway/src/servicecatalog/catalog-refresh.ts`
- Test: `packages/gateway/src/servicecatalog/catalog-refresh.test.ts`
- Modify: `packages/gateway/src/platform/assemble/scheduler-mesh.ts` — exactly **3 net lines** (495 → 498): one import of `createSchedulerCatalogRefresher`, one construction line, one `catalogRefresher.trigger();` after `ownershipRefresher?.trigger()` (~L379). Nothing is returned from it and `platform/assemble.ts` is not touched.

**Interfaces:**
- Consumes: `projectDeclaredServices` (Task 1/2), `createPassScheduler` (`util/pass-scheduler.ts`, the same way `ownership/ownership-refresh.ts` uses it), `loadNimbusServiceConfigsFromConfigDir` (`config/nimbus-toml.ts`).
- Produces:
  - `export interface CatalogRefresherDeps { readonly debounceMs: number; readonly loadConfigs: () => readonly ServiceConfig[]; readonly project: (configs: readonly ServiceConfig[]) => ProjectionSummary; readonly onError?: (err: unknown) => void }`
  - `export interface CatalogRefresher { trigger(): void; stop(): void }`
  - `export function createCatalogRefresher(deps: CatalogRefresherDeps): CatalogRefresher`
  - `export const CATALOG_DEBOUNCE_MS = 5_000`
  - `export function createSchedulerCatalogRefresher(configDir: string, db: Database, logger: Logger, debounceMs: number = CATALOG_DEBOUNCE_MS): CatalogRefresher` — the production wiring (raw loader, `projectDeclaredServices(db, c, Date.now())`, `onError` → `logger.warn({ err }, "service catalog projection skipped: …")`), which also calls `trigger()` once before returning (the boot pass). `Logger` is the type `scheduler-mesh.ts`'s `syncLogger` already has.

Shutdown (pinned, Antigravity plan review): the refresher is **not** registered in `sidecarStops`. The pass scheduler's debounce timer is `unref`'d (`util/pass-scheduler.ts` L21) so it never holds the process open, and the projection is one synchronous transaction, so it cannot be interrupted midway; a debounce that fires after the DB has closed throws into `onError` and is logged. `stop()` stays on the interface for tests.

Semantics (pinned): `loadConfigs` is the RAW loader, which throws on a malformed block. A throw goes to `onError` and the pass makes **no** projection call — never the degrade-to-empty loader, which would delete every service item (Review Focus 1). In production `onError` logs a warning naming the config error.

- [ ] **Step 1: Write the failing tests** in `catalog-refresh.test.ts` (inject fakes; no DB):
  - `runs the projection with loaded configs` — trigger, await the debounce (inject `debounceMs: 0`) → `project` called once with the configs.
  - `a loader throw skips the projection` — `loadConfigs` throws → `project` never called, `onError` called once with the error.
  - `stop refuses later runs` — `stop()` then `trigger()` → `project` not called.
  - `scheduler factory runs a boot pass` — `createSchedulerCatalogRefresher` on a temp config dir holding one `[ci.service.payments]` block and a migrated in-memory DB → after the debounce, a `service:payments` item exists. (Set the debounce via an optional fourth `debounceMs` param defaulting to `CATALOG_DEBOUNCE_MS`, passed `0` here.)
- [ ] **Step 2: Run to confirm failure** — `bun test packages/gateway/src/servicecatalog/catalog-refresh.test.ts`; Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `createCatalogRefresher` and `createSchedulerCatalogRefresher`, then add the three lines to `scheduler-mesh.ts`: `const catalogRefresher = createSchedulerCatalogRefresher(paths.configDir, db, syncLogger);` and the post-sync `catalogRefresher.trigger();`. On a demo gateway it runs too (local writes only, I41-safe) — no special case.
- [ ] **Step 4: Run to confirm pass** — the new test file (now including the factory test), plus `bun test packages/gateway/src/platform/assemble` → all PASS; `bun run audit:file-size` → PASS.
- [ ] **Step 5: Commit** — `feat(gateway): refresh service items at boot and after each sync (Phase 8 S1a)`

---

### Task 4: Docs and preflight

**Files:**
- Modify: `docs/architecture.md` (new short subsection under the index/graph section: declared services as items, the `catalog` namespace on `service:<id>`, `belongs_to` links, the no-delete-on-malformed-config rule)
- Modify: `docs/roadmap.md` § Phase 8 Wave 1 — progress note on the ownership-graph row: "S1a ✅ <date>: declared services indexed as `service` items + `catalog` namespace"; plus the `--scorecard-status` drop note on the `nimbus services` row (spec § 5 S1d).
- Modify: `docs/CHANGELOG.md` — dated entry.
- Modify: `.claude/commands/nimbus-file-map.md` — `servicecatalog/`.
- Modify: `CLAUDE.md` and `GEMINI.md` only if a summary line becomes false (it should not).

- [ ] **Step 1:** Write the doc changes above. Every path cited must exist (`audit:doc-refs`).
- [ ] **Step 2:** Run `bun run preflight:fast` → PASS; run `bun test packages/gateway/src/servicecatalog packages/gateway/src/graph packages/gateway/src/ownership` → PASS.
- [ ] **Step 3:** Confirm `git diff origin/main...HEAD --stat` shows no `docs/superpowers/` path.
- [ ] **Step 4: Commit** — `docs: record Phase 8 S1a (declared services as items)`; open the PR titled `feat(gateway): index declared services as service items (Phase 8 S1a)` with auto-merge (`gh pr merge --squash --auto`).
