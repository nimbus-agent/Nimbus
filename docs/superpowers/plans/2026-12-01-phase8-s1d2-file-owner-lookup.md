# Phase 8 S1d-2 — Who Owns This File: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `nimbus owners <file>` and `nimbus ask "who owns <file>?"` answer from CODEOWNERS and the service's team, locally, alongside the existing blame ranking.

**Architecture:** One pure lookup, `servicecatalog/file-owner-lookup.ts`: a local file path → its root's repo (the ownership pass's `workspace --tracks_remote--> repo` edge, whose external id is the same `<provider>:<id>` URN `repo_file` uses) → that repo's effective CODEOWNERS (`ownersForPath`) → the service (`serviceForRoot`) → the service's owners from the S1d-1 service view. The ownership brief gains a CODEOWNERS lane and the service's team; a new read-only model tool `who_owns` exposes the same lookup to `nimbus ask`. Nothing is written; the graph gains no team nodes (ruling below).

**Tech Stack:** Bun, TypeScript strict, `bun:sqlite`, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S1 (S1d); roadmap Phase 8 Wave 1 "Ownership graph" row.

## Global Constraints

- Branch `dev/asaf/phase8-s1d2` off `origin/main` after S1d-1 merges; worktree `.claude/worktrees/phase8-s1d2`; `bun install`.
- **Ruling (team graph nodes deferred):** no `team` graph entity or new relation type in this slice. The spec's "project teams into the graph" has no consumer yet (`nimbus owners`, `nimbus ask` and `nimbus services` all read the lookup directly); a team node waits for a traversal that needs it (S6 or later). Cost if wrong: one more slice adds nodes from the same lookup.
- **CODEOWNERS status** for a file, one of: `found` (owners, possibly `[]` = explicitly unowned, with the matching rule's line), `no_match` (a CODEOWNERS exists, no rule matches), `no_file` (the repo was fetched and has no CODEOWNERS), `not_fetched` (the repo has no `repo_file` rows yet), `fetch_failed` (the repo's files, or the CODEOWNERS the forge would read, could not be fetched; with the detail), `unsupported_provider` (a remote on a forge whose files are not fetched, such as Bitbucket), `no_repo` (the root tracks no GitHub/GitLab remote). Each renders differently; none renders as "nobody owns this".
- The lookup reads only; no `dbRun`, no egress, no model inside the lookup.
- Baselined files never grow: `engine/agent.ts` (712) and `agents/_lib/brief-disclosures.ts` (672). Adding the tool to `agent.ts` is paid for by a pure move of its `toolGuidance`/`consentGuidance`/`envelopeNote` strings to a new `engine/agent-tool-guidance.ts`; the baseline is lowered with `audit:file-size --update`.
- `who_owns` is read-only, wrapped by `wrapToolForLlm` (I11), withheld from point-in-time turns (it reads the current repo files), and gets no HITL type.
- The negotiate disclosure and the owners gap note stop saying "There is no CODEOWNERS" (false once CODEOWNERS is indexed). Both say the ranking is authorship-derived and that CODEOWNERS and on-call rotations are not factored into it. The negotiate anchors change with the text; `disclosure-anchor-coverage.test.ts` still finds an anchor containing "CODEOWNERS".

## Review Focus

1. **A file in a root with no remote, or a GitLab/GitHub remote never fetched** — `no_repo` / `not_fetched`, never "unowned". (Task 1.)
2. **A CODEOWNERS rule with no owners matching the file** — `found` with `[]`, shown as "explicitly unowned by CODEOWNERS (line N)". (Task 1.)
3. **A path outside every configured root, or a relative path** — the same resolution `nimbus owners` uses today (`resolveOwnershipPath`); outside → the existing refusal, not a crash. (Tasks 1, 3.)
4. **Windows paths** — backslashes become `/` before matching. (Task 1.)
5. **The model passes a hostile path** (`../../etc/passwd`, 10 KB string) — refused by length and root resolution; the tool output is wrapped (I11). (Task 3.)

---

### Task 1: The file-owner lookup

**Files:** Create `packages/gateway/src/servicecatalog/file-owner-lookup.ts` (+ test); modify `packages/gateway/src/ownership/ownership-store.ts` (`repoUrnForRoot`) and `packages/gateway/src/servicecatalog/codeowners.ts` (`ownersForPathWithLines`).

**Interfaces:**
- `export type CodeownersAnswer = { readonly status: "found"; readonly owners: readonly string[]; readonly file: string; readonly line: number } | { readonly status: "no_match"; readonly file: string } | { readonly status: "fetch_failed"; readonly detail: string } | { readonly status: "no_file" | "not_fetched" | "unsupported_provider" | "no_repo" }` (`fetch_failed`: the repo's rows are all `error`, or the effective CODEOWNERS position holds an `error`/`over_cap` row (S1b review: `effectiveCodeowners` does not fall past it), carrying that row's `detail` (`"over the size cap"` for `over_cap`); `unsupported_provider`: a Bitbucket or other non-GitHub/GitLab remote — the same states S1d-1's service view uses)
- `export type FileOwnerAnswer = { readonly repoUrn: string | null; readonly relPath: string; readonly codeowners: CodeownersAnswer; readonly service: { readonly id: string; readonly owners: readonly Sourced<string>[] } | null }`
- `export function lookupFileOwner(db: Database, repoRoot: string, relPath: string): FileOwnerAnswer` — `repoRoot`/`relPath` as `resolveOwnershipPath` returns them. Repo URN: the `repo` entity reached from workspace `filesystem:<repoRoot>` by `tracks_remote` (add `repoUrnForRoot(db, root): string | null` to `ownership/ownership-store.ts`, type-scoped like `serviceForRoot`, selecting the repo's `external_id`, NOT its `label` (the label is `owner/name`; the external id is the `<provider>:<id>` URN `repo_file` uses): `SELECT rp.external_id AS urn FROM graph_entity w JOIN graph_relation tr ON tr.from_id = w.id AND tr.type = 'tracks_remote' JOIN graph_entity rp ON rp.id = tr.to_id AND rp.type = 'repo' WHERE w.type = 'workspace' AND w.external_id = ? LIMIT 1`). Service: `serviceForRoot`; its owners: `buildServiceViews(db).find(...)?.owners ?? []`.
- `ownersForPath` returns the owners but not the rule line: add `export function matchingRule(rules, path): CodeownersRule | undefined` per section to `codeowners.ts`? — no: for one section (GitHub) the line is the last match; for GitLab sections report the line of the LAST section's winning rule. S1b's review made the parser dialect-aware: `parseCodeowners(text, provider)` takes the provider from the repo URN, a rule may carry `exclude` (GitLab `!`, which leaves the path unowned in its section) and `glob` (the form the matcher evaluates); `ownersForPathWithLines` must use the same exclusion pass and `r.glob ?? r.pattern`, which it gets for free by being the function `ownersForPath` calls. An excluded section contributes the exclusion rule's line. Implement as `export function ownersForPathWithLines(rules, path): { owners: readonly string[]; lines: readonly number[] } | undefined` in `codeowners.ts` and have `ownersForPath` call it (behaviour unchanged; existing tests stay green). `CodeownersAnswer.found.line` is the line of the last section that contributed owners, and the last line (an exclusion's) only when `owners` is `[]`; `ownersForPathWithLines` returns `lines` in section order with a parallel `contributed: readonly boolean[]` so the lookup can pick it.
- [ ] **Step 1: Failing tests** (seed with the ownership pass's store helpers used by `ownership-store.test.ts`, `projectDeclaredServices`, `recordRepoFiles`): `found` with owners and the rule line; `found` with `[]`; `no_match`; `no_file` (fetched, only `missing` rows); `not_fetched`; `no_repo` (root with no `tracks_remote`); `unsupported_provider` (a `bitbucket:` remote); `fetch_failed` (all rows `error`); the service and its catalog-info owner; Windows-style `relPath` with `\` matches; `ownersForPathWithLines` on a two-section GitLab file returns both lines.
- [ ] **Step 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/servicecatalog packages/gateway/src/ownership`).
- [ ] **Step 5: Commit** — `feat(gateway): look up a file's CODEOWNERS owners and service team (Phase 8 S1d-2)`

---

### Task 2: CODEOWNERS in `nimbus owners`

**Files:** Modify `agents/_lib/ownership-types.ts` (`OwnershipBrief.codeowners: CodeownersAnswer | null` — null for a service or summary query; `service` gains `owners: readonly Sourced<string>[]`), `agents/ownership.ts` (a fifth lane calling `lookupFileOwner` when a path resolved; the service lane adds the service view's owners: when the query is `--service <id>` the path does not resolve, so the lane takes the requested id directly and fills `brief.service = { id, owners }` from `buildServiceViews(ctx.db)`, matched case-insensitively), `agents/_lib/render/ownership.ts` (a `### CODEOWNERS` section after `### Owners`, and the service line `### Rolls up to service: pay — owner group:default/payments-team (catalog-info)`), the gap note in `agents/ownership.ts`, the negotiate disclosure in `agents/_lib/brief-disclosures.ts` (+ its anchors) and the three pinned tests (`disclosure-anchor-coverage.test.ts`, `brief-disclosures.test.ts`, `negotiate.test.ts`); CLI `packages/cli/src/commands/owners.ts` if it renders fields itself.

**Rendered CODEOWNERS lines (pinned):** `found` → `@acme/payments, @alice (CODEOWNERS line 12)`; `found` `[]` → `explicitly unowned (CODEOWNERS line 12)`; `no_match` → `no rule in CODEOWNERS matches this path`; `no_file` → `the repository has no CODEOWNERS`; `not_fetched` → `not fetched yet (the GitHub or GitLab sync fetches it)`; `fetch_failed` → `could not be fetched: <detail>`; `unsupported_provider` → `CODEOWNERS is fetched only from GitHub and GitLab`; `no_repo` → `this root tracks no GitHub or GitLab repository`.

**Gap note / disclosure text (pinned):** owners: "Blame measures who wrote lines, not who is accountable. CODEOWNERS and on-call rotations are not factored into this ranking (CODEOWNERS is shown separately when indexed), and reviewer data (`reviewed` edges from GitHub PR reviews) is not either — so this is authorship-derived ownership." Negotiate anchors: `["authorship-derived", "CODEOWNERS and on-call rotations are not factored"]`.
- [ ] **Step 1: Failing tests** — ownership agent test: a path with a fetched CODEOWNERS gets `codeowners.status === "found"` and the rendered section; a service query gets `codeowners: null` and the service owners; each of the seven statuses renders its pinned line, plus `found` with `[]` (eight rendered variants); the gap note text; the negotiate anchor tests updated to the new text (they fail on the old text first).
- Service line: `— owner <x>` for one owner, `— owners <x>, <y>` for several, each `value (source)`; no owners → the bare `### Rolls up to service: pay`.
- `brief-disclosures.ts` must stay at or under its 672-line baseline (`bun run audit:file-size`).
- [ ] **Step 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/agents packages/cli/src/commands/owners.test.ts`).
- [ ] **Step 5: Commit** — `feat(gateway): CODEOWNERS and the service's team in nimbus owners (Phase 8 S1d-2)`

---

### Task 3: `who_owns` for `nimbus ask`

**Files:** Modify `gateway-main.ts` (pass `ownershipRoots: () => ownershipRoots(configDir)` — the helper `handleOwnership` uses — to `createNimbusEngineAgent`); create `engine/agent-tool-guidance.ts` (pure move of `consentGuidance` + `toolGuidance` + `envelopeNote` from `engine/agent.ts`, as a function of nothing — the strings are constant), `engine/who-owns-tool.ts` (+ test); modify `engine/agent.ts` (import both; register `who_owns: wrapToolForLlm("index", "who_owns", whoOwnsTool, deps.auditDb)`), `engine/point-in-time.ts` (`"who_owns"` in `POINT_IN_TIME_WITHHELD_TOOL_IDS`: current repo files), `engine/agent.coverage.test.ts` (sorted built-ins list), the guidance sentence: `For "who owns <file>" use who_owns(path), never searchLocalIndex: it reads CODEOWNERS, the service and its team, and says when CODEOWNERS is not fetched.`; `docs/structure-audit/file-size-baseline.json` lowered for `engine/agent.ts`.

**Interfaces:**
- `createWhoOwnsTool(deps: { readonly localIndex: LocalIndex; readonly roots: () => readonly string[] })` — input `{ path: string }` (zod, 1..1024 chars); resolves with `resolveOwnershipPath(roots(), path, exists)`; outside every root → `{ refused: "path is outside every indexed root" }`; else `lookupFileOwner(...)` plus the top 3 blame owners from `findFileEntity` + `ownersOf` (labelled `authorship`).
- `roots` comes from the same source `handleOwnership` uses (`ownershipRoots(configDir)`); thread it through `AgentDeps` as an optional `ownershipRoots?: () => readonly string[]` (absent → the tool refuses with "no indexed roots").
- [ ] **Step 1: Failing tests** — the tool on a seeded index returns CODEOWNERS owners, service, team and authorship; outside a root → refused; a 2000-char path → zod rejection; `agent.coverage.test.ts` lists `who_owns`; the point-in-time census passes; `i11-tool-output-envelope.test.ts` pattern covers `who_owns`.
- [ ] **Step 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/engine packages/gateway/src/security-invariants/i11-tool-output-envelope.test.ts`).
- [ ] **Step 5: Commit** — `feat(gateway): who_owns answers "who owns this file?" in nimbus ask (Phase 8 S1d-2)`

---

### Task 4: Docs and preflight

`docs/architecture.md` (lookup, statuses, ruling on team nodes), `docs/roadmap.md` (Ownership graph row: ✅ for the file → service → team lookup and `nimbus ask`; team graph nodes deferred with the reason), `docs/CHANGELOG.md`, `docs/cli-reference.md` (`nimbus owners` CODEOWNERS section), `.claude/commands/nimbus-agent-patterns.md` (ownership lanes), `.claude/commands/nimbus-file-map.md`. `bun run preflight:fast` → PASS. PR `feat: who owns this file — CODEOWNERS and the service's team in nimbus owners and nimbus ask (Phase 8 S1d-2)`, auto-merge.

## Review record

Antigravity round 1: three BINDING findings, all applied — `gateway-main.ts` wires `ownershipRoots`; `repoUrnForRoot` selects the repo's `external_id`; Task 1's file list names `ownership-store.ts` and `codeowners.ts`. Non-binding adopted: service-owner render format, the `brief-disclosures.ts` size check, a Bitbucket test (now `unsupported_provider`, aligned with S1d-1's review fix, plus `fetch_failed`).
