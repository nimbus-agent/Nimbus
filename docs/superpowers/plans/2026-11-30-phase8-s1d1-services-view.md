# Phase 8 S1d-1 — The Service View and `nimbus services`: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `nimbus services list|show` shows every service — declared in `nimbus.toml`, or found in a bound repo's `catalog-info.yaml` — with its repos and owners, every field labelled with where it came from.

**Architecture:** A pure read-time view (`servicecatalog/service-view.ts`) merges three sources the gateway already stores: the declared `service` items (S1a), and the `repo_file` rows (S1b) parsed with `parseCatalogInfo` and `parseCodeowners`. Nothing is written; the graph projection, team nodes and the file → service → team lookup are S1d-2. A read-only IPC namespace `services.list` / `services.show` backs a CLI command. Backstage (S1c) later becomes one more source of the same view.

**Tech Stack:** Bun, TypeScript strict, `bun:sqlite`, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S1 (S1d, Merge, P8-1).

## Global Constraints

- Branch `dev/asaf/phase8-s1d1` off `origin/main` AFTER PR #2265 (S1b) has merged; worktree `.claude/worktrees/phase8-s1d1`; `bun install`.
- **Precedence (P8-1, as the sources exist today):** a declared service's id, repos and existence come from `nimbus.toml`; its owner comes from a `catalog-info.yaml` Component in one of its bound repos (`spec.owner`), else from that repo's effective `CODEOWNERS` catch-all rule; every owner value carries its `source`. Declared `nimbus.toml` has no owner key, so nothing declared is overridden. Later sources (Backstage, S1c) slot in between `nimbus.toml` and `catalog-info.yaml`.
- **Matching a Component to a declared service (spec § 5 S1 Merge):** a Component whose `metadata.name` lower-cased equals a declared service id is ABSORBED by that service wherever it lives (a declared id always absorbs a same-named catalog entity); when its repo is not one the service binds, the service gets the note `catalog-info Component "<name>" found in <repo URN>, which this service does not bind`. Otherwise, a Component in a repo bound to EXACTLY ONE declared service, and the only Component in that repo, is absorbed by that service (a lone-component convenience; a repo bound to several services needs name equality — the spec's `catalog_ref` key for names that differ lands with S1c, recorded as a ruling). Any other Component becomes its own service, id `metadata.name` lower-cased, `declared: false`, `sources: ["catalog-info"]`; two such Components with the same id merge (repos unioned). Ids are therefore unique, so `show <id>` is unambiguous.
- **CODEOWNERS owner for a repo:** `ownersForPath` over only the catch-all rules (`*`, `/*`, `**`, `/**`, `/`), which keeps GitLab section semantics (each section's last catch-all, unioned). A service's CODEOWNERS owners are the union over its bound repos (first-seen order). A repo whose CODEOWNERS has no catch-all contributes no repo-level owner (per-path owners are S1d-2's lookup). `codeowners` per service: `"not fetched"` when none of its bound repos has `repo_file` rows; `"found"` when any has a `found` CODEOWNERS; else `"none"`.
- **Files read:** both `catalog-info.yaml` and `catalog-info.yml` (the S1b allowlist); the effective CODEOWNERS by `effectiveCodeowners` after checking the URN prefix is `github:` or `gitlab:`. Stored repos are enumerated with a direct `SELECT DISTINCT repo_urn FROM repo_file` (reads are unrestricted by `repo-file-confined`).
- Read-only: no `dbRun`, no egress, no model. The `services` namespace is CLI-only: added to `FORBIDDEN_OVER_LAN` (+ the I5 test), not in the Tauri allowlist. (`GET /v1/services/resolve` is a different, existing route; untouched.)
- New files < 500 lines. `ipc/server/dispatchers/ops-rpcs.ts` is at 483, so `tryDispatchServicesRpc` goes in a NEW `ipc/server/dispatchers/services-rpcs.ts`, re-exported from `ipc/server/dispatchers.ts` and added to `PHASE4_PLATFORM_DISPATCHERS` in `phase4-router.ts`.

## Review Focus

1. **No repo files fetched yet** (fresh install, sync not run) — declared services still list, with `owner: none (CODEOWNERS not fetched)`, never "unowned". (Task 1.)
2. **A monorepo with several Components** — each becomes a service; only a name match (or a lone Component) merges into the declared service. (Task 1.)
3. **A malformed catalog-info.yaml** — the declared service still lists; `show` carries the parse error as a note. (Task 1.)
4. **`--owned-by` with a Backstage-style ref vs a bare name** — `group:default/payments-team`, `payments-team` and `@acme/payments` (a CODEOWNERS team) each match what they name, case-insensitively, and nothing else. (Task 1.)
5. **Unknown id on `show`** — exit 1 with a message, never an empty object. (Task 3.)

---

### Task 1: The service view

**Files:** Create `packages/gateway/src/servicecatalog/service-view.ts` (+ `service-view.test.ts`).

**Interfaces:**
- `export type ServiceSource = "nimbus.toml" | "catalog-info" | "CODEOWNERS"`
- `export type Sourced<T> = { readonly value: T; readonly source: ServiceSource }`
- `export type ServiceView = { readonly id: string; readonly declared: boolean; readonly sources: readonly ServiceSource[]; readonly repos: readonly string[] /* URNs */; readonly owners: readonly Sourced<string>[]; readonly system: Sourced<string> | null; readonly lifecycle: Sourced<string> | null; readonly codeowners: "found" | "none" | "not fetched"; readonly notes: readonly string[] }`
- `export function buildServiceViews(db: Database): ServiceView[]` — sorted: declared first, then by id.
- `export function filterServiceViews(views: readonly ServiceView[], f: { readonly ownedBy?: string; readonly declared?: boolean; readonly source?: ServiceSource }): ServiceView[]` (`declared: true` = only declared, `false` = only catalog-info-only) — `ownedBy` compares case-insensitively against each owner value and against its name part (`group:default/payments-team` matches `payments-team`; `@acme/payments` matches only `@acme/payments`).
- Reads: `item` rows `service='nimbus' AND type='service'` (metadata `repos`), `readRepoFiles(db, urn)` per bound repo plus every repo with stored rows, `effectiveCodeowners`, `parseCodeowners`, `parseCatalogInfo` (the provider is the URN prefix).
- [ ] **Step 1: Failing tests** (seed with `projectDeclaredServices` and `recordRepoFiles`, as the S1b tests do): declared service, no repo files → `codeowners: "not fetched"`, `owners: []`; catalog-info Component named like the service → owner `{value: "group:default/payments-team", source: "catalog-info"}`, system/lifecycle sourced; no catalog-info but CODEOWNERS `* @acme/payments` → owner from `CODEOWNERS`, `codeowners: "found"`; CODEOWNERS without a catch-all → no owner, `codeowners: "found"`; both → catalog-info owner wins, CODEOWNERS owner NOT listed; a lone Component with a different name in a repo bound to one service merges; the same lone Component in a repo bound to TWO services → its own `declared: false` service; two Components in one repo → the non-matching one is its own service; a Component in an unbound repo named like a declared service → absorbed, with the "does not bind" note, and exactly one entry with that id; a `catalog-info.yml` (not `.yaml`) is read; a service binding two repos unions their CODEOWNERS catch-all owners; a GitLab CODEOWNERS with two sections' catch-alls → both sections' owners; malformed catalog-info → note, service still listed; `filterServiceViews` cases of Review Focus 4; `--declared` and `--source catalog-info`.
- [ ] **Step 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/servicecatalog/service-view.test.ts`).
- [ ] **Step 5: Commit** — `feat(gateway): the read-time service view (Phase 8 S1d-1)`

---

### Task 2: `services.list` / `services.show`

**Files:** Create `ipc/services-rpc.ts` (+ test, modelled on `ipc/flags-rpc.ts`); create `ipc/server/dispatchers/services-rpcs.ts` (`tryDispatchServicesRpc`); wire `phase4-router.ts`, `ipc/server/dispatchers.ts`; `ipc/lan-rpc.ts` (`"services"` in `FORBIDDEN_OVER_LAN`) + `security-invariants/i05-lan-method-allowlist.test.ts`.

**Interfaces:**
- `services.list { ownedBy?: string; declared?: boolean; source?: ServiceSource; limit?: number (1..1000, default 200) }` → `{ services: ServiceView[]; matched: number; notFetched: number }` (`notFetched` = declared services whose repos have no `repo_file` rows yet).
- `services.show { id: string }` → `{ service: ServiceView | null }`.
- Strict params (unknown keys, bad types, bad `source` → `-32602`).
- [ ] **Step 1: Failing tests** — params validation; list filters pass through; `matched` before `limit`; show found/null; I5: `services.list` and `services.show` refused over LAN.
- [ ] **Step 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/ipc/services-rpc.test.ts packages/gateway/src/security-invariants/i05-lan-method-allowlist.test.ts packages/gateway/src/ipc/server`).
- [ ] **Step 5: Commit** — `feat(gateway): services.list and services.show (Phase 8 S1d-1)`

---

### Task 3: `nimbus services list|show`

**Files:** Create `packages/cli/src/commands/services.ts` (+ test, modelled on `commands/flags.ts`); register in `commands/registry.ts`, `commands/index.ts`, `cli/src/index.ts`, `commands/help.ts`.

**Interfaces / output (pinned):**
- `nimbus services list [--owned-by <team>] [--declared] [--source nimbus.toml|catalog-info|CODEOWNERS] [--limit N] [--json]`: a table `SERVICE  OWNER (SOURCE)  REPOS  SOURCES` (first owner shown, `+N` when more; `—` with `(CODEOWNERS not fetched)` or `(none)`), then `showing N of M` when cut, then a line counting declared services whose repo files are not fetched yet.
- `nimbus services show <id> [--json]`: every field with its source (`owner: group:default/payments-team (catalog-info)`), repos, `codeowners`, notes. Unknown id → stderr message, exit 1.
- [ ] **Step 1: Failing tests** — arg parsing (incl. bad `--source`), table + counts lines, `--json` passthrough, show found/unknown (exit 1), help lists `nimbus services`.
- [ ] **Step 2–4:** RED, implement, GREEN (`bun test packages/cli/src/commands/services.test.ts packages/cli/src/commands/help.test.ts`).
- [ ] **Step 5: Commit** — `feat(cli): nimbus services list|show (Phase 8 S1d-1)`

---

### Task 4: Docs and preflight

`docs/cli-reference.md` (`nimbus services`), `docs/architecture.md` (service view: sources, precedence, matching rules, CLI-only/LAN-forbidden), `docs/roadmap.md` (Wave 1 `nimbus services list / show` row: ✅ for list/show with `--owned-by`, `--declared`, `--source`; `--scorecard-status` dropped note already there), `docs/CHANGELOG.md`, `.claude/commands/nimbus-ipc.md` (`services` namespace), `.claude/commands/nimbus-file-map.md`. `bun run preflight:fast` → PASS; no `docs/superpowers/` in the diff. Commit `docs: record Phase 8 S1d-1`; PR `feat: nimbus services — declared and catalog-info services with their owners (Phase 8 S1d-1)`, auto-merge.

## Review record

Antigravity round 1: four BINDING findings, all applied — a declared id absorbs a same-named Component (spec § 5 Merge), so ids are unique; the lone-component rule applies only to a repo bound to exactly one service (`catalog_ref` deferred to S1c, a ruling); `catalog-info.yml` is read too; the dispatcher goes in a new `services-rpcs.ts`. Non-binding adopted: one `declared` filter name; stored repos enumerated directly; CODEOWNERS catch-all owners unioned across repos and GitLab sections; provider guard before `effectiveCodeowners`.
