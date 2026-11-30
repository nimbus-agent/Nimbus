# Phase 8 S1b — Repo Files (CODEOWNERS, catalog-info.yaml): Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** For every GitHub or GitLab repository bound to a declared service, the gateway fetches `CODEOWNERS` and `catalog-info.yaml` from the default branch during sync, stores each file's status, and parses them into CODEOWNERS rules and Backstage entities — the substrate S1b-2/S1d project into services, teams and the file → service → team lookup.

**Architecture:** A new table `repo_file` (V111) with one row per (repo, path): `found` with content, `missing`, `over_cap` or `error`, plus `fetched_at` — so "no CODEOWNERS" and "not fetched yet" stay distinguishable (no row = never fetched). A bounded pass (`servicecatalog/repo-file-fetch.ts`, injected fetcher, modelled on `prfiles/pr-file-fetch.ts`) runs inside the GitHub and GitLab syncs over the REST APIs those syncs already use (gateway sync never calls connector MCP tools; spec § 5 S1b as corrected). Two pure parsers turn stored content into rules and entities. No connector-package change.

**Tech Stack:** Bun, TypeScript strict, `bun:sqlite`, `js-yaml` (already a gateway dependency), `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S1 (S1b as corrected at planning; "Shared entity parser").

## Global Constraints

- Branch `dev/asaf/phase8-s1b` off `origin/main`; worktree `.claude/worktrees/phase8-s1b`; `bun install`.
- **Path allowlist, exact:** `CODEOWNERS`, `.github/CODEOWNERS`, `docs/CODEOWNERS` (GitLab also reads `.gitlab/CODEOWNERS`), `catalog-info.yaml`, `catalog-info.yml`. No other path is ever requested.
- **Caps:** a file over 64 KiB is `over_cap` (content not stored); at most 3 repos per sync tick per provider; a repo is re-fetched at most once every 6 hours; each request takes a token from `ctx.rateLimiter.tryAcquire` and the pass stops (never blocks) when none is left.
- File content is parsed by the gateway and never sent to a model (no embedding: `repo_file` is not an item).
- Migration per `nimbus-db-migrations`: `index/repo-file-v111-sql.ts`, `simpleStep(110, 111, …)`, `CURRENT_SCHEMA_VERSION = 111`, `docs/schema-reference.md`. `repo_file` is written only by `servicecatalog/repo-file-store.ts` — enforced by a new static rule `repo-file-confined` modelled on `scripts/structure-audit/invariants/cost-line.ts` (+ its test, registered in `check-nimbus-invariants.ts` and the report).
- `connectors/github-sync.ts` is baselined at 1297 lines and may not grow: first move `runPrFilePassBestEffort` (and only what it alone uses) into `connectors/github-pr-file-pass.ts`, then add the repo-file call. `audit:file-size` must pass.
- Egress: the fetches are part of the sync run, which `recordSyncEgress` already ledgers (I29 `sync` class); no new egress class.
- No `any`; `path.join` for filesystem paths only (repo paths are POSIX strings by definition).

## Review Focus

1. **A repo with no CODEOWNERS** — stored `missing`, distinguishable from a repo never fetched (no row). (Task 1, Task 2.)
2. **A 1 MB catalog-info.yaml or a binary CODEOWNERS** — `over_cap` / `error`, content never stored or parsed. (Task 2, Task 3.)
3. **Rate limit or 401 mid-pass** — the pass stops, rows already written stay, the sync's own error handling is unchanged: GitHub rethrows `UnauthenticatedError` as its PR-file pass does; GitLab records an `error` row and continues, as its side passes do. (Task 3.)
4. **Hostile YAML** (anchors bomb, `!!js/function`, deeply nested, 1,000 documents) — parsed with `CORE_SCHEMA`, a document/entity cap (100 entities), failures recorded as a parse error, never a throw into sync. (Task 4.)
5. **A service whose repo was unbound** — its stored rows are not refreshed; they are pruned when no declared service binds the repo any more. (Task 2.)

---

### Task 1: `repo_file` table and store

**Files:** Create `packages/gateway/src/index/repo-file-v111-sql.ts`, `packages/gateway/src/servicecatalog/repo-file-store.ts` (+ test); Modify `index/migrations/runner.ts`, `index/local-index.ts` (`CURRENT_SCHEMA_VERSION = 111`); Create `scripts/structure-audit/invariants/repo-file.ts` (+ `.test.ts`), register it; `docs/schema-reference.md`.

**Interfaces:**
- DDL: `repo_file (repo_urn TEXT NOT NULL, path TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('found','missing','over_cap','error')), content TEXT, size_bytes INTEGER, detail TEXT, fetched_at INTEGER NOT NULL, PRIMARY KEY (repo_urn, path)) WITHOUT ROWID`; `content` non-null only for `found`.
- `export type RepoFileStatus = "found" | "missing" | "over_cap" | "error"`
- `export type RepoFileRow = { readonly repoUrn: string; readonly path: string; readonly status: RepoFileStatus; readonly content: string | null; readonly sizeBytes: number | null; readonly detail: string | null; readonly fetchedAt: number }`
- `export function recordRepoFiles(db: Database, repoUrn: string, rows: readonly Omit<RepoFileRow, "repoUrn">[]): void` — replaces every row of that repo in one transaction.
- `export function readRepoFiles(db: Database, repoUrn: string): RepoFileRow[]`
- `export function lastFetchedAt(db: Database, repoUrn: string): number | null`
- `export function pruneRepoFilesExcept(db: Database, keepRepoUrns: ReadonlySet<string>): number`
- [ ] **Step 1: Failing tests** — migration V110→V111 creates the table (a `runner-v111.test.ts` like its siblings); store round-trip; replace semantics (a path absent from the new set is gone); `content` rejected for a non-`found` status (store throws); never-fetched repo → `readRepoFiles` `[]` and `lastFetchedAt` null; prune keeps only listed repos; the static rule flags an `INSERT INTO repo_file` outside the store and passes the store.
- [ ] **Step 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/servicecatalog/repo-file-store.test.ts packages/gateway/src/index/migrations scripts/structure-audit/invariants/repo-file.test.ts`), `bun run audit:invariants`.
- [ ] **Step 5: Commit** — `feat(gateway): repo_file table for fetched repository files (V111, Phase 8 S1b)`

---

### Task 2: The fetch pass

**Files:** Create `packages/gateway/src/servicecatalog/repo-file-fetch.ts` (+ test).

**Interfaces:**
- `export const REPO_FILE_PATHS: Readonly<Record<"github" | "gitlab", readonly string[]>>` — the allowlist above, in that order.
- `export const REPO_FILE_MAX_BYTES = 65_536`, `REPO_FILE_REPOS_PER_TICK = 3`, `REPO_FILE_REFRESH_MS = 6 * 3_600_000`.
- `export type FetchedFile = { kind: "found"; content: string; sizeBytes: number } | { kind: "missing" } | { kind: "over_cap"; sizeBytes: number } | { kind: "error"; detail: string }`
- `export type RepoFileFetcher = (providerId: string, path: string) => Promise<FetchedFile>` — throws only `RateLimitError` (both providers) or, for GitHub only, `UnauthenticatedError`; the pass rethrows them.
- Sync code reaches the store only through `SyncContext` capabilities (the `prFileCandidates` / `recordPrChangedFiles` pattern, `sync/sync-capabilities.ts`, db closed over gateway-side; add them to the test-helper allowlist): `repoFileDue(provider: "github" | "gitlab", nowMs: number): readonly string[]` (the provider ids of that provider's bound repos that are due, oldest first), `recordRepoFiles(repoUrn, rows)`, `pruneRepoFilesExcept(keepRepoUrns)`, `boundRepoUrns(): readonly string[]`.
- **Repo naming, pinned:** a repo URN is `<provider>:<providerId>` (`github:owner/name`, `gitlab:group/project`, the `ServiceConfig.repos` form); the fetcher always receives the bare provider id; `repo_file.repo_urn` always stores the URN; the pass builds the URN as `${provider}:${providerId}`.
- `export async function runRepoFilePass(deps: { provider: "github" | "gitlab"; due: readonly string[]; fetch: RepoFileFetcher; record: (repoUrn: string, rows: readonly Omit<RepoFileRow, "repoUrn">[]) => void; tryAcquire: () => Promise<boolean>; nowMs: number }): Promise<{ fetchedRepos: number; skippedForBudget: number }>` — `due` are provider ids from `ctx.repoFileDue`; due repos = bound repos never fetched or fetched more than `REPO_FILE_REFRESH_MS` ago, oldest first; at most `REPO_FILE_REPOS_PER_TICK`; for each, every allowlisted path (one awaited `tryAcquire` per request, `() => ctx.rateLimiter.tryAcquire(provider)`; none left → stop the pass without recording a partial repo); `recordRepoFiles` per completed repo; finally `pruneRepoFilesExcept` over all bound repos of every provider is NOT done here (Task 3 calls it once with both providers' sets).
- [ ] **Step 1: Failing tests** (fake fetcher): fetches only due repos, oldest first, 3 per tick; records `found`/`missing`/`over_cap`/`error` per path; a repo fetched 1 h ago is skipped; no tokens → nothing recorded and `skippedForBudget` counts; a `RateLimitError` mid-repo stops the pass, that repo unrecorded, earlier repos kept; an `UnauthenticatedError` is rethrown; content of a found file over the cap is never stored (fetcher reports `over_cap`).
- [ ] **Step 2–4:** RED, implement, GREEN.
- [ ] **Step 5: Commit** — `feat(gateway): bounded repo-file fetch pass (Phase 8 S1b)`

---

### Task 3: GitHub and GitLab fetchers, wired into the syncs

**Files:** Create `connectors/github-pr-file-pass.ts` (moved `runPrFilePassBestEffort`, pure move), `connectors/repo-file-fetchers.ts` (+ test); Modify `connectors/github-sync.ts`, `connectors/gitlab-sync.ts` (+ whatever `SyncContext` capability the pass needs: a `boundRepoUrns()` read of declared services' repos, added in `sync/sync-capabilities.ts` and the test-helper allowlist like `prFileCandidates`).

**Interfaces:**
- `export function githubRepoFileFetcher(deps: { restRoot: string; pat: string; fetchImpl: typeof fetch }): RepoFileFetcher` — `GET {restRoot}/repos/{owner}/{name}/contents/{path}` (default branch: no `ref`), JSON form (`Accept: application/vnd.github+json`), reading `size` first — `size > REPO_FILE_MAX_BYTES` → `over_cap` without decoding; `type !== "file"` → `error`; base64 decode; non-UTF-8 → `error`. 404 → `missing`. 401 → `UnauthenticatedError`; rate limit → via the sync's existing `throwGithubRateLimitErrorIfApplicable`. Same-origin only (`fetchSameOriginOnly`).
- `export function gitlabRepoFileFetcher(deps: { apiBase: string; pat: string; fetchImpl: typeof fetch }): RepoFileFetcher` — `GET {apiBase}/projects/{encoded project}/repository/files/{encoded path}?ref=HEAD` (dots `%2E`, as `gitlab-files.ts` does); `size` from the JSON before decoding; 404 → `missing`; **401/403 → an `error` row (`detail: "unauthorized"`), never `UnauthenticatedError`** — `gitlab-sync.ts` (L208–214) deliberately keeps side passes out of the connector's credential-health signal; 429 → `RateLimitError`.
- Wiring: in each sync, after the existing PR-file pass and best-effort like it (non-auth, non-rate-limit errors warn and continue), call `runRepoFilePass` with the bound repos of that provider; then `pruneRepoFilesExcept` with every bound repo URN.
- [ ] **Step 1: Failing tests** — each fetcher against a stubbed `fetchImpl`: found (base64 decoded), 404 missing, size over cap without reading content, a directory → error, invalid UTF-8 → error, GitHub 401 → `UnauthenticatedError`, GitLab 401/403 → `{ kind: "error", detail: "unauthorized" }` and no throw, same-origin refusal of a cross-origin redirect. One sync-level test per provider (the existing sync test harness) that a bound repo gets `repo_file` rows after a sync tick and an unbound one does not.
- [ ] **Step 2–4:** RED, implement (move `runPrFilePassBestEffort` first, prove github-sync tests unchanged), GREEN (`bun test packages/gateway/src/connectors/github-sync packages/gateway/src/connectors/gitlab-sync packages/gateway/src/connectors/repo-file-fetchers.test.ts`), `bun run audit:file-size`.
- [ ] **Step 5: Commit** — `feat(gateway): fetch CODEOWNERS and catalog-info.yaml during GitHub and GitLab sync (Phase 8 S1b)`

---

### Task 4: The parsers

**Files:** Create `packages/gateway/src/servicecatalog/codeowners.ts` (+ test), `packages/gateway/src/servicecatalog/catalog-info.ts` (+ test).

**Interfaces:**
- `export type CodeownersRule = { readonly pattern: string; readonly owners: readonly string[]; readonly line: number }`
- `export function parseCodeowners(text: string): { rules: CodeownersRule[]; skipped: number }` — comments and blank lines ignored; escaped `\#` kept; a rule with no owners kept with `owners: []` (GitHub semantics: unowned); GitLab `[Section]` headers ignored (section names dropped, rules kept, `^[Section]` optional marker ignored); at most 5,000 rules, more → `skipped`.
- `export function ownersForPath(rules: readonly CodeownersRule[], path: string): readonly string[] | undefined` — gitignore-style matching, LAST matching rule wins (GitHub/GitLab semantics); `undefined` = no rule matched. The matcher is a segment-by-segment glob walker (`*` within a segment, `**` across segments, leading `/` anchors, trailing `/` = directory), NOT a regex built from the pattern — no backtracking blow-up on hostile patterns; pattern length capped at 512.
- Trailing comments: `#` preceded by whitespace starts a comment (an escaped `\#` does not), so `/src/ @team # core` has owners `[@team]`.
- `export function effectiveCodeowners(rows: readonly RepoFileRow[], provider: "github" | "gitlab"): RepoFileRow | undefined` — the file the forge itself uses: GitHub `.github/CODEOWNERS`, then `CODEOWNERS`, then `docs/CODEOWNERS`; GitLab `CODEOWNERS`, then `docs/CODEOWNERS`, then `.gitlab/CODEOWNERS`; first `found` wins.
- `export type CatalogEntity = { readonly kind: string; readonly name: string; readonly namespace: string; readonly owner: string | null; readonly system: string | null; readonly lifecycle: string | null; readonly type: string | null; readonly annotations: Readonly<Record<string, string>> }`
- `export function parseCatalogInfo(text: string): { entities: CatalogEntity[]; errors: string[] }` — `js-yaml` `loadAll` with `CORE_SCHEMA` (no custom tags), at most 100 documents; skip `null` / non-object documents (empty `---` sections); keep only `apiVersion: backstage.io/v1alpha1|v1beta1`, `kind` in `Component | API | System | Resource | Group`, string `metadata.name`; `namespace` default `default`; annotations kept only for the keys S1c/S1d read (`github.com/project-slug`, `gitlab.com/project-slug`, `backstage.io/source-location`, `pagerduty.com/service-id`, `pagerduty.com/integration-key` is DROPPED (a secret-like value), `datadoghq.com/dashboard-url`, `grafana/dashboard-selector`); any other document or a YAML error → an entry in `errors`, never a throw — the parse is wrapped in `try/catch (e: unknown)` so a `RangeError` (stack overflow on deep nesting) is an error entry too.
- [ ] **Step 1: Failing tests** — CODEOWNERS: GitHub example file (comments, `*`, `/docs/`, `*.js`, `apps/**/x`), last match wins, unowned rule, GitLab sections, escaped `#`, rule cap. catalog-info: a two-document file (Component + Group); `spec.owner` → `owner`; unknown kind skipped; a `!!js/function` tag → error (CORE_SCHEMA rejects); an anchor bomb within 100 documents does not hang (bounded by js-yaml's alias handling: assert it returns or errors within the test timeout); 101 documents → only 100 read plus an error; the PagerDuty integration key is not kept.
- [ ] **Step 2–4:** RED, implement, GREEN.
- [ ] **Step 5: Commit** — `feat(gateway): CODEOWNERS and catalog-info.yaml parsers (Phase 8 S1b)`

---

### Task 5: Docs and preflight

`docs/architecture.md` (the service-catalog section: repo files, statuses, caps, cadence, the parsers; no projection yet), `docs/schema-reference.md` (V111), `docs/SECURITY-INVARIANTS.md` static-rules list (`repo-file-confined`) if that file lists static rules (else the D-rule doc that does), `docs/roadmap.md` (Wave 1 progress note), `docs/CHANGELOG.md`, `.claude/commands/nimbus-file-map.md`, `.claude/commands/nimbus-db-migrations.md` (latest version), `CLAUDE.md` and `GEMINI.md` (the status line's `schema V110` → `V111`; `audit:status-drift` checks it). `bun run preflight:fast` → PASS; no `docs/superpowers/` in the diff. Commit `docs: record Phase 8 S1b (repo files)`; PR `feat(gateway): fetch CODEOWNERS and catalog-info.yaml for declared services (Phase 8 S1b)`, auto-merge.

## Review record

Antigravity round 1: four BINDING findings, all applied — the pass reaches the store through `SyncContext` capabilities, not a `Database`; GitLab 401/403 is an `error` row, never `UnauthenticatedError` (gitlab-sync keeps side passes out of credential health); `CLAUDE.md`/`GEMINI.md` schema line; repo URN vs provider id pinned. Round 2: two BINDING (the fetcher test list now separates GitHub 401 from GitLab 401/403; `tryAcquire` is async, awaited) — applied; non-binding: capability renamed `pruneRepoFilesExcept`, null YAML documents skipped. Round 1 non-binding adopted: segment-walker glob matcher (no regex), `RangeError` caught, trailing CODEOWNERS comments, `effectiveCodeowners` per provider search order.
