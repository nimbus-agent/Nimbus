# Phase 8 S3 — Contextual HTTP Reads: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The browser extension can fetch a PR pre-review (`POST /v1/prereview`) and an incident record (`GET /v1/incidents?url=…`) from the local gateway with a scoped clip token.

**Architecture:** Two bearer-authed READ routes in the existing pipeline of `ipc/http-server.ts`, each gated by `requireScopedSurface` on a route key in `ipc/http-route-auth.ts`. Pre-review gets a new `prereview` scope (absent from `LEGACY_SCOPES`); incident records use the existing `data` scope. Neither route is on `WRITE_ROUTE_ALLOWLIST`, writes, ledgers egress, or reaches a model.

**Tech Stack:** Bun, TypeScript strict, `bun:sqlite`, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S3 (as revised by Antigravity rounds 1–3).

## Global Constraints

- Branch `dev/asaf/phase8-s3` off `origin/main`; worktree `.claude/worktrees/phase8-s3`; `bun install`. Spec/plan never land on `main`.
- Read routes only: never add either route to `WRITE_ROUTE_ALLOWLIST` or the I13 list (I13 forbids read POSTs there). `POST /v1/prereview` branches off **before** `handleWrite`, exactly like `POST /v1/clips/related` (`ipc/http-server.ts` ~L283).
- Both handlers read through the read-only `db` handle passed to the read pipeline; no `dbRun`, no egress row, no model.
- Clip-scoped reads stay off `HTTP_ROUTES` / `openapi/v1.yaml`.
- `ipc/http-server.ts` is 338 lines: each route adds ≤ 3 lines there; handlers live in new files under `ipc/http-server/` (< 500 lines each).
- The IPC `prreview.run` / `incident.get` owner-kind gates stay untouched.

## Review Focus

1. **A token without the scope** — a `clip`/`briefs` (legacy) token, or a `data` token on `/v1/prereview`, gets `403` with the scope refusal body every other scoped read returns, and the build never runs. (Tasks 1, 2.)
2. **A legacy bare-string token** is upgraded to `LEGACY_SCOPES` only; it must NOT gain `prereview`. (Task 1.)
3. **A URL that is not indexed, ambiguous, or not a PR** — pre-review answers `404`/`409`/`422` with the `PrereviewMissReason`, never `500`. (Task 1.)
4. **An indexed item that is not an incident trigger, or a trigger with no assembled record yet** — `404` with a reason that says which, never an empty `200`. (Task 2.)
5. **Wrong method** — `GET /v1/prereview` and `POST /v1/incidents` do not fall through to the write dispatcher or a data read; they answer `405` like other read routes. (Tasks 1, 2.)

---

### Task 1: `prereview` scope and `POST /v1/prereview`

**Files:**
- Modify: `packages/gateway/src/clips/api-scopes.ts` — append `"prereview"` to `API_SCOPES` (last), doc comment paragraph saying why it is absent from `LEGACY_SCOPES` (the brief quotes the owner's own past review text).
- Modify: `packages/gateway/src/ipc/http-route-auth.ts` — `export const ROUTE_KEY_PREREVIEW = "POST /v1/prereview"`; table entry `{ kind: "clip", scope: "prereview" }` with a comment; add to the clip-read route-key union.
- Create: `packages/gateway/src/ipc/http-server/prereview-read.ts`
- Modify: `packages/gateway/src/ipc/http-server.ts` — branch next to `/v1/clips/related`.
- Test: `packages/gateway/src/ipc/http-server/prereview-read.test.ts`; update the enumerations that pin scope and route lists (`clips/api-scopes.test.ts`, `ipc/http-route-auth.test.ts`, and whatever `bun test packages/gateway/src/ipc packages/gateway/src/clips packages/gateway/src/security-invariants` turns red — I30's pairing test, `http-read-gates.test.ts`, `http-server-surfaces.test.ts`).

**Interfaces:**
- Consumes: `requireScopedSurface` (`ipc/http-server/_shared.ts`), `buildPrereviewBrief(db, url, nowMs)` and `PrereviewError { reason: PrereviewMissReason }` (`prreview/prreview-build.ts`), `renderPrereview` (`agents/_lib/prreview-render.ts`).
- Produces: `export async function handlePrereviewRead(req: Request, db: Database, opts: ReadOnlyHttpServerOptions, now?: () => number): Promise<Response>`

Response contract (pinned):
- `200 { markdown: string, brief: PrereviewBrief }` (same shape as `prreview.run`).
- Body must be a JSON object `{ url: string }` → else `400 { error: "invalid_request", detail }`; unparseable → `400 { error: "invalid_json" }`.
- `PrereviewError` → status by reason: `not_indexed` 404, `ambiguous` 409, `not_a_pr` 422, `unresolvable_url` 400; body `{ error: "unresolved", reason, detail: <message> }`.
- Scope refusal → whatever `requireScopedSurface` returns (unchanged). Disabled surface → `404` (same `notFound` the related route uses).
- `GET /v1/prereview` → `405` with `Allow: POST`.

- [ ] **Step 1: Write the failing tests** in `prereview-read.test.ts`, following the harness `ipc/http-read-gates.test.ts` uses to stand up a read server with a token store (reuse its helpers; no `mock.module`):
  - `serves a brief to a prereview-scoped token` — seed a merged-history fixture the way `prreview/prreview-build.test.ts` does, POST `{ url }` → 200, `markdown` non-empty, `brief.pr.url` equals the URL.
  - `refuses a token without the prereview scope` — tokens scoped `["clip","briefs"]`, `["data"]`, `["agents"]` → each 403, body equal to the refusal the `data` routes give.
  - `a legacy bare-string token does not gain prereview` — legacy-form token → 403.
  - `maps each miss reason to its status` — four URLs (unknown, ambiguous fixture, a non-PR item, `ftp://x`) → 404/409/422/400 with matching `reason`.
  - `rejects a non-object body` — `[]` → 400 `invalid_request`; `not json` → 400 `invalid_json`.
  - `GET is 405` — 405, `Allow: POST`.
  - `is not on the write allowlist` — `WRITE_ROUTE_ALLOWLIST` contains no entry ending ` /v1/prereview`.
- [ ] **Step 2: Run to confirm failure** — `bun test packages/gateway/src/ipc/http-server/prereview-read.test.ts`; Expected: FAIL (module not found).
- [ ] **Step 3: Implement** the scope, route key, handler and the `http-server.ts` branch (`if (url.pathname === "/v1/prereview") return handlePrereviewRead(req, db, opts);` placed before `tryBearerAuthedGet`, handling both methods inside the handler).
- [ ] **Step 4: Run to confirm pass** — the new file, then `bun test packages/gateway/src/ipc packages/gateway/src/clips packages/gateway/src/security-invariants > <workspace>/t1.log`; Expected: 0 fail (update each pinned enumeration that legitimately gains `prereview`; never loosen an assertion that is about LEGACY_SCOPES).
- [ ] **Step 5: Commit** — `feat(gateway): POST /v1/prereview behind a new prereview clip scope (Phase 8 S3)`

---

### Task 2: `GET /v1/incidents?url=`

**Files:**
- Modify: `packages/gateway/src/ipc/http-route-auth.ts` — `ROUTE_KEY_INCIDENTS_GET = "GET /v1/incidents"`, `{ kind: "clip", scope: "data" }`, comment: an incident record is a summary of index rows already readable under `data`; the IPC `incident.get` owner-kind gate is not loosened.
- Create: `packages/gateway/src/ipc/http-server/incident-read.ts`
- Modify: `packages/gateway/src/ipc/http-server.ts` — one line in `tryBearerAuthedGet` before `tryDataScopedGet`.
- Test: `packages/gateway/src/ipc/http-server/incident-read.test.ts`

**Interfaces:**
- Consumes: `resolveItemByUrl(db, url)` (`index/resolve-by-url.ts`, the house URL ladder used by `/v1/items/resolve`), `getByTriggerItem(db, itemId)` (`incident/incident-store.ts`).
- Produces: `export async function handleIncidentRead(req: Request, url: URL, db: Database, opts: ReadOnlyHttpServerOptions): Promise<Response>`

Response contract (pinned):
- Query `url` required → else `400 { error: "invalid_request", detail: "url is required" }`.
- `resolveItemByUrl` not found → `404 { error: "not_found", reason: <resolver reason> }`; ambiguous → `409 { error: "ambiguous", candidates: [{ id, title, url }] }` (capped by the resolver).
- Resolved but `getByTriggerItem` null → `404 { error: "not_found", reason: "no_incident_record", detail: "this item has no assembled incident record" }`.
- Found → `200 { id, version, status, assembledAtMs, record: <JSON.parse(record_json)>, markdown }`.
- Non-GET on the path → `405`, `Allow: GET` (no write dispatch).

**Ruling (planning, recorded here):** the spec said "several matches → newest, count disclosed". The plan instead uses the shared resolver, which answers ambiguity rather than guessing (the same contract as `/v1/items/resolve`, which the browser extension already consumes). Cost if wrong: an extension on an alert page whose URL matches two items shows "ambiguous" instead of a record.

- [ ] **Step 1: Write the failing tests** (same harness as Task 1): `serves the record to a data-scoped token` (seed a PagerDuty incident item with `url`, upsert a record with `upsertIncidentRecord` as `incident-store.test.ts` does → 200, `record.id` matches); `refuses a token without data` (`["prereview"]` → 403); `missing url is 400`; `unindexed url is 404 not_indexed`; `indexed non-trigger item is 404 no_incident_record`; `POST is 405 and never reaches the write dispatcher`.
- [ ] **Step 2: Run to confirm failure** — `bun test packages/gateway/src/ipc/http-server/incident-read.test.ts`; Expected: FAIL (module not found).
- [ ] **Step 3: Implement** route key, handler, the `tryBearerAuthedGet` line, and the `POST /v1/incidents` → 405 guard (check in the `/v1/prereview`-style branch so it is answered before `handleWrite`).
- [ ] **Step 4: Run to confirm pass** — new file, then the Task 1 Step 4 suite; Expected: 0 fail.
- [ ] **Step 5: Commit** — `feat(gateway): GET /v1/incidents?url= under the data scope (Phase 8 S3)`

---

### Task 3: Docs and preflight

**Files:** `docs/SECURITY-INVARIANTS.md` (I13 read-POST list gains `/v1/prereview`; the clip-scope list gains `prereview`), `docs/architecture.md` (HTTP API section: the two routes, scopes, status codes), `docs/cli-reference.md` (`nimbus clip scopes` accepted values), `docs/roadmap.md` (Phase 8 Wave 7 both rows ✅ with date), `docs/CHANGELOG.md`, `.claude/commands/nimbus-http-write-surface.md` (one line: the two routes are reads and why they are off the allowlist).

- [ ] **Step 1:** Write the doc changes; every cited path must exist.
- [ ] **Step 2:** `bun run preflight:fast` → PASS (includes `audit:status-drift`, `audit:doc-refs`).
- [ ] **Step 3:** `git diff origin/main...HEAD --stat` shows no `docs/superpowers/` path.
- [ ] **Step 4: Commit** — `docs: record Phase 8 S3 (prereview and incident HTTP reads)`; PR `feat(gateway): pre-review and incident records over HTTP for the browser extension (Phase 8 S3)`, auto-merge.
