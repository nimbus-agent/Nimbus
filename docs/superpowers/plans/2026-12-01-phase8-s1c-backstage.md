# Phase 8 S1c — Backstage as a Service Source: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An optional, read-only Backstage connector feeds catalog entities into the local index, and `nimbus services` merges them as a source between `nimbus.toml` and `catalog-info.yaml`; a new `catalog_ref` key matches a declared service to a differently named entity.

**Architecture:** A gateway-only sync (no `nimbus-mcp-servers` package — gateway syncs call REST directly, like `openai_billing` and `jenkins-cost-sync`) reads `GET <base>/api/catalog/entities/by-query` with a bearer token from the Vault, maps each entity through the shared entity parser already used for `catalog-info.yaml`, and stores one `backstage:catalog_entity` item per Component/System/Group (metadata only). The S1d-1 service view reads those items as the `backstage` source.

**Tech Stack:** Bun, TypeScript strict, `bun:sqlite`, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S1 (S1c, Shared entity parser, Merge).

## Global Constraints

- Branch `dev/asaf/phase8-s1c` off `origin/main` after S1d-2 merges (it edits `service-view.ts`); worktree `.claude/worktrees/phase8-s1c`.
- **Correction to the spec (recorded):** "both repos" → gateway only. Gateway syncs never call connector MCP tools; a Backstage sync is a gateway `Syncable` like `openai_billing`. No `nimbus-mcp-servers` release, no `BUNDLED_CONNECTORS` entry; `audit:connector-registry-drift` does not read `CONNECTOR_SERVICE_IDS`.
- Read-only. No HITL type, no write row (spec: `catalog.entity.update` is not in this slice).
- Vault keys `backstage.base_url`, `backstage.token`; read with `ctx.getSecret("base_url")` / `ctx.getSecret("token")` — never a quoted `"backstage.token"` literal (static rule D11).
- Base URL: https, or http only to localhost/127.0.0.1/[::1] (Jenkins' `safeBase` rule); every request through `fetchSameOriginOnly`; error details are fixed strings, never a response or request message (the base URL is a Vault value).
- Bounds: at most 5 000 entities a run (page size 500, at most 10 pages), at most 64 KB metadata per item (the store cap), kinds `Component`, `System`, `Group` only (the merge reads nothing else); sync interval 1 h.
- Precedence per field (spec § Merge): declared `nimbus.toml` > Backstage server > `catalog-info.yaml` > `CODEOWNERS`; every field keeps its `source`.
- Egress: the scheduler's per-run `sync.run` ledger row covers the sync; the auth handler's credential probe (if added) appends its own row as Jenkins' does (`auth.ts` `verifyBeforeStore`).
- No graph entity types or relation types (as S1d-2's ruling on teams: nothing traverses them yet).

## Review Focus

1. **A Backstage server that is down, 401s, or returns HTML** — the sync records a fixed error and keeps the previous items; it never empties the catalog. (Task 2.)
2. **Pagination that never ends** (a cursor that repeats) — stops at the page cap. (Task 2.)
3. **An entity with no `metadata.name`, a non-string owner, or 10 MB of annotations** — skipped and counted, not stored. (Tasks 1, 2.)
4. **`catalog_ref` naming an entity that does not exist, or two declared services naming the same ref** — a note on the service, no merge; never both absorbing it. (Task 3.)
5. **A Backstage entity and a `catalog-info.yaml` Component with the same name** — one service, the Backstage value winning field by field, both sources listed. (Task 3.)

---

### Task 1: Shared entity mapping for API entities

**Files:** Modify `packages/gateway/src/servicecatalog/catalog-info.ts` (+ test).

**Interfaces:**
- Produces: `export function entityOf(raw: unknown): { entity: CatalogEntity } | { error: string }` — the object-level half of `parseCatalogInfo` (which now calls it per YAML document; behaviour unchanged). `CatalogEntity` gains `namespace: string` (default `"default"`) and `repos: readonly string[]`: repo URNs from the annotations `github.com/project-slug` (`github:<slug>`), `gitlab.com/project-slug` (`gitlab:<slug>`), and `backstage.io/source-location` (`url:https://github.com/<o>/<r>/…` → `github:<o>/<r>`; gitlab.com likewise; anything else ignored).
- [ ] **Step 1: Failing tests** — `entityOf` on an API-shaped Component (with `metadata.namespace`, `spec.owner`, the three annotations) returns the namespace and `repos: ["github:acme/pay"]`; a missing `metadata.name` is an error; a non-object is an error; `parseCatalogInfo` tests unchanged and green.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/servicecatalog/catalog-info.test.ts`).
- [ ] **Step 5: Commit** — `feat(gateway): one entity mapping for catalog-info and the Backstage API (Phase 8 S1c)`

### Task 2: The Backstage connector

**Files:** Create `packages/gateway/src/connectors/backstage-sync.ts` (+ test), `packages/gateway/src/connectors/safe-base-url.ts` (+ test; `safeBase` moved out of `jenkins-cost-sync.ts`, which imports it). Modify the registration sites: `connectors/connector-catalog.ts` (`CONNECTOR_SERVICE_IDS`, `CONNECTOR_SYNC_INTERVAL_MS` 3 600 000), `connectors/connector-secrets-manifest.ts` (`backstage: ["backstage.base_url", "backstage.token"]` + its test), `catalog/connector-catalog-meta.ts` (display "Backstage", description ≤100 chars), `connectors/connector-oauth-unsupported.ts` (token connector), `sync/rate-limiter.ts` (`Provider` + `DEFAULT_QUOTAS`, 60/min burst 10), `platform/assemble-sync-registrations.ts` (`syncScheduler.register(createBackstageSyncable())`), the `REPLACE_ITEM_SET_TYPES` entry for `backstage` → `catalog_entity`, `ipc/connector-rpc-handlers/auth.ts` (`PAT_CONNECTOR_AUTH_HANDLERS.backstage`: `--api-base` + `--token`, `stripTrailingSlashes`, `safeBase` check, `verifyBeforeStore` probe `GET <base>/api/catalog/entities/by-query?limit=1`), CLI `packages/cli/src/commands/connector/auth-appliers.ts` (+ an observability-style applier reading `--api-base`/`--token`, env `NIMBUS_BACKSTAGE_URL`/`BACKSTAGE_TOKEN`), `extensions/connector-requirements.ts` (`TOKEN_CONNECTOR_AUTH_FLAGS`).

**Interfaces:**
- `createBackstageSyncable(): Syncable` — one run: read both secrets (missing → not configured), `safeBase` (refused → fixed error), page `GET /api/catalog/entities/by-query?filter=kind=component,kind=system,kind=group&limit=500[&cursor=…]` through `fetchSameOriginOnly` with `Authorization: Bearer`, one `ctx.rateLimiter.acquire("backstage")` per page; stop at no `pageInfo.nextCursor`, a repeated cursor, 10 pages, or 5 000 entities; map each through `entityOf`; on a complete run `ctx.replaceItemSet("catalog_entity", rows)`; on any failure throw (401/403 → `UnauthenticatedError`, 429 → `RateLimitError`, else a fixed-string error) so the previous items stand. Item: `service "backstage"`, `type "catalog_entity"`, `externalId` `<kind>:<namespace>/<name>` lower-cased, `title` the name, `url` `<base>/catalog/<namespace>/<kind>/<name>`, metadata `{ kind, namespace, name, owner, system, lifecycle, repos, truncated? }` (no description, no raw annotations).
- [ ] **Step 1: Failing tests** (fake fetch): two pages then done; a repeated cursor stops; 401 → `UnauthenticatedError` and no `replaceItemSet`; HTML/invalid JSON → error, previous items kept; an entity without a name skipped and counted; `http://example.com` base refused, `http://localhost:7007` allowed; a cross-origin redirect refused; the registration sites (connector-catalog, secrets manifest, catalog meta, oauth-unsupported, auth handler) by their existing exact-set tests.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/connectors packages/gateway/src/catalog packages/gateway/src/ipc/connector-rpc-handlers packages/gateway/src/sync packages/cli/src/commands/connector`).
- [ ] **Step 5: Commit** — `feat(gateway): read-only Backstage connector (Phase 8 S1c)`

### Task 3: Backstage and `catalog_ref` in the service view

**Files:** Modify `metrics/dora-config.ts` + its nimbus.toml parsing (`catalog_ref` optional string key in `[ci.service.<id>]` / `[metrics.dora.<id>]`, format `<kind>:<namespace>/<name>`, kind and namespace optional → `component`, `default`; malformed → the existing config error), `servicecatalog/declared-projection.ts` (store `catalogRef` in the service item's metadata), `servicecatalog/service-view.ts` (source `backstage` in `SERVICE_SOURCES`; read `backstage:catalog_entity` items; Components absorbed by a declared service whose `catalogRef` equals the entity ref, else by equal name; Groups and Systems feed nothing but the owner/system names already on Components), `ipc/services-rpc.ts` (source accepts `backstage`), CLI `commands/services.ts` (`--source backstage`, usage text).

**Rules:** Backstage Component values precede catalog-info values per field (owners: a Backstage owner list replaces catalog-info's for that service, each owner sourced). A `catalogRef` that matches no Backstage entity → note `catalog_ref <ref> matches no Backstage entity`. Two declared services with the same `catalogRef` → neither absorbs it; note on both. A Backstage-only Component is a catalog-only service (id = name lower-cased), sources `["backstage"]`, merged with a same-named catalog-info Component.
- [ ] **Step 1: Failing tests** — each Review Focus 4–5 case; `--source backstage` filter; `catalog_ref` parsing (good, default kind/namespace, malformed); a declared service with `catalog_ref` absorbs a differently named Component.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/servicecatalog packages/gateway/src/metrics packages/gateway/src/ipc/services-rpc.test.ts packages/cli/src/commands/services.test.ts`).
- [ ] **Step 5: Commit** — `feat(gateway): Backstage entities and catalog_ref in nimbus services (Phase 8 S1c)`

### Task 4: Docs and preflight

`docs/architecture.md` (Backstage source section; precedence), `docs/cli-reference.md` (`nimbus connector auth backstage --api-base --token`, vault keys table, `catalog_ref`, `--source backstage`), `docs/roadmap.md` (Backstage row ✅ read-only; write row deferred), `docs/CHANGELOG.md`, `.claude/commands/nimbus-file-map.md`, `.claude/commands/nimbus-connector-authoring.md` (gateway-only connectors: the site list above). `bun run preflight:fast` → PASS; PR `feat: Backstage as a service source, and catalog_ref (Phase 8 S1c)`, auto-merge.
