# Phase 12 application security: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give an AppSec engineer one deduplicated, deterministically ranked view of their scanners'
findings, plus a context-aware verdict on every dependency-bot PR. Everything is built on the local
index.

**Architecture:**
- A normalized `security_finding` table (V116) is projected centrally from `item` upserts, the same way
  `syncGraphFromIndexedItem` already hooks `upsertIndexedItem`. Every security consumer reads it.
- Repo attribution that needs config (`[security.project_repos]`) and cross-scanner merging happen at
  **read time**, so the write path stays config-free.
- The agents follow the excellence agent's shape (`emitBriefWithSynthesis`, reserved sections, I31).

**Tech stack:** Bun 1.4, TypeScript strict, `bun:sqlite`, `bun test`, Biome.

**Spec:** `docs/superpowers/specs/2026-12-13-phase12-appsec-design.md`. Sections 9–12 override sections
5–8 where they differ; read all of it. This plan and the spec stay on the branch only and are deleted
before the last PR (Task 9.3).

**Scope of detail:** slice 1 (Tasks 1.1–1.7) is planned to the step. Slices 2–9 and the
`nimbus-mcp-servers` PRs are planned at task level, each to be expanded to steps immediately before it
starts. Each expansion goes through the same Antigravity review gate.

## Global Constraints

- No `any`; external data is `unknown`, narrowed with the helpers in `connectors/unknown-record.ts` and
  `connectors/_lib/field-helpers.ts`.
- SQLite writes only through `dbRun` / `dbExec` / `dbStmtRun` (`db/write.ts`, I14). Parameters are
  bound (I9).
- New files are under 500 lines. A file in `docs/structure-audit/file-size-baseline.json` never grows.
  That covers `index/migrations/runner.ts` (982), `index/local-index.ts` (1040),
  `connectors/github-sync.ts` (1142), and `connectors/{snyk,semgrep,sonarqube}-sync.test.ts`. New
  tests go in new files.
- Coverage floor: 85% line and 80% branch per file (CI Linux is authoritative).
- Paths use `path.join` / `os.tmpdir()`.
- Every PR updates `docs/CHANGELOG.md`, the `docs/roadmap.md` "Last updated" line and, when a status
  line becomes false, `CLAUDE.md` + `GEMINI.md`. Schema-version restatements are re-derived with
  `bun run audit:status-drift`.
- Severity scale: `critical | high | medium | low | info`. Status: `open | resolved | suppressed`.
  Kind: `vuln | code | secret | misconfig | license`. Source: `snyk | semgrep | sonarqube | wiz | trivy
  | gitguardian`.
- A secret value, partial match or secret hash is never stored, logged, rendered or sent to a model.
- A NULL repo never merges with an attributed finding (spec §9.1).
- SonarQube: only `type = VULNERABILITY` issues, plus `security_hotspot` items from slice 5, are
  projected (§10, finding 14).
- `bun run preflight:fast` passes before every push. PR titles use a conventional type. Squash only.
  The spec and plan paths never reach `main`.

## Review Focus

1. **A scanner payload with fields missing or of the wrong type** (no severity, CVE list not an array,
   `repository_url` not a URL). The projection returns a finding with NULLs, or `null`. It never throws
   inside the item upsert, which would abort the whole sync batch. Owned by Task 1.3: the
   `projections never throw on malformed metadata` test.
2. **An item re-synced with a status change** (open → fixed, ignored → reopened). Its finding row
   updates in place, `first_seen` is kept, and `resolved_at` is set or cleared. Owned by Task 1.4: the
   `re-upsert keeps first_seen and moves status` test.
3. **An item deleted upstream, or a connector removed.** Its findings and advisory rows go too, with no
   orphans. Owned by Task 1.4: the `delete paths remove findings and advisories` test.
4. **Two findings with overlapping but unequal CVE sets, on the same package and repo**, where the
   order of arrival must not matter. They form one group either way. Owned by Task 1.6: the
   `merging is order independent` test.
5. **A `[security.project_repos]` value that is not a valid URN.** It is reported as a config error
   naming the key, never silently dropped. Owned by Task 1.5: the `rejects an invalid URN value` test.

---

## Slice 1: the findings store (one PR: `feat(security): a normalized findings store (V116)`)

### Task 1.1: V116 schema

**Files:**
- Create: `packages/gateway/src/index/security-finding-v116-sql.ts`
- Create: `packages/gateway/src/index/migrations/steps-v114-plus.ts`
- Create: `packages/gateway/src/index/migrations/step-helpers.ts`: move the step type and
  `simpleStep` out of `runner.ts`, which imports them back. This avoids an import cycle between
  `runner.ts` and the new steps file.
- Modify: `packages/gateway/src/index/migrations/runner.ts`: move the `simpleStep(113, 114, …)` (V114)
  and `simpleStep(114, 115, …)` (V115) entries and their imports into `steps-v114-plus.ts`, and spread
  `...STEPS_V114_PLUS` in their place. The file must not grow; it shrinks.
- Modify: `packages/gateway/src/index/local-index.ts:298`: `CURRENT_SCHEMA_VERSION = 116`.
- Test: `packages/gateway/src/index/migrations/security-finding-v116.test.ts`

**Interfaces:**
- Produces: tables `security_finding` and `security_finding_advisory` (columns below);
  `SECURITY_FINDING_V116_SQL`, `SECURITY_FINDING_V116_DESCRIPTION`; `STEPS_V114_PLUS:
  readonly IndexedSchemaStep[]`. Use the step type `runner.ts` already uses; export it if it isn't
  exported.

```sql
CREATE TABLE IF NOT EXISTS security_finding (
  item_id         TEXT PRIMARY KEY,          -- item.id
  source          TEXT NOT NULL,
  kind            TEXT NOT NULL,
  severity        TEXT NOT NULL,
  raw_severity    TEXT,
  status          TEXT NOT NULL,
  raw_status      TEXT,
  package         TEXT,                      -- normalized "ecosystem:name"; NULL when not a package finding
  package_version TEXT,
  fixed_version   TEXT,
  repo_urn        TEXT,                      -- derived from the payload; NULL when unknown
  project_ref     TEXT,                      -- "<source>:<project id/key>" for read-time mapping
  file_path       TEXT,
  line            INTEGER,
  rule            TEXT,
  confidence      TEXT,
  exploit_signal  TEXT,
  dedupe_key      TEXT,                      -- code/misconfig/secret only (spec §10, finding 11)
  first_seen      INTEGER NOT NULL,
  last_seen       INTEGER NOT NULL,
  resolved_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_security_finding_repo ON security_finding(repo_urn, status);
CREATE INDEX IF NOT EXISTS idx_security_finding_project ON security_finding(project_ref, status);
CREATE INDEX IF NOT EXISTS idx_security_finding_package ON security_finding(package);
CREATE TABLE IF NOT EXISTS security_finding_advisory (
  item_id     TEXT NOT NULL,
  advisory_id TEXT NOT NULL,                 -- "CVE-…" upper-cased, or the source's advisory id
  PRIMARY KEY (item_id, advisory_id)
);
CREATE INDEX IF NOT EXISTS idx_security_finding_advisory_id ON security_finding_advisory(advisory_id);
```

- [ ] **Step 1: Write the failing test** `security-finding-v116.test.ts`:
  - `migrating a V115 database to V116 creates both tables and their indexes`. Build the DB through
    `migrated-db-template.ts` (or the helper the V115 test uses) to 115, then run the migrations to
    116. Assert `PRAGMA table_info(security_finding)` has the 21 columns above, and that
    `sqlite_master` lists the four index names.
  - `CURRENT_SCHEMA_VERSION equals maxRegisteredIndexedSchemaVersion()`: `116 === 116`.
- [ ] **Step 2: Run** `bun test packages/gateway/src/index/migrations/security-finding-v116.test.ts`.
  Expected: FAIL (the table doesn't exist; the version is 115).
- [ ] **Step 3: Implement** the SQL file (with a header comment in the V115 file's style), `step-helpers.ts`, the steps file with **all three** steps (`simpleStep(113,114,…)`,
  `simpleStep(114,115,…)`, `simpleStep(115,116,…)`) and the version bump. Add a test assertion that the exported
  `STEPS_V114_PLUS` has no gap (`INDEXED_SCHEMA_STEPS` stays module-private): each step's `fromVersion` equals the previous step's `toVersion`,
  from 113 to 116.
- [ ] **Step 4: Run** the new test, `bun test packages/gateway/src/index`, and
  `bun run audit:file-size`. Expected: PASS. `runner.ts` is at or under 982 lines.
- [ ] **Step 5: Run** `bun run audit:status-drift`. Update each schema restatement it names (`CLAUDE.md`
  and `GEMINI.md` "schema V115" → "V116", `docs/architecture.md` schema reference) until it passes.
- [ ] **Step 6: Commit** `feat(index): V116 security_finding tables`.

### Task 1.2: Normalization helpers

**Files:**
- Create: `packages/gateway/src/security/findings/normalize.ts`
- Test: `packages/gateway/src/security/findings/normalize.test.ts`

**Interfaces:**
- Produces (all pure):
  - `type FindingSeverity = "critical" | "high" | "medium" | "low" | "info"`
  - `type FindingStatus = "open" | "resolved" | "suppressed"`
  - `type FindingKind = "vuln" | "code" | "secret" | "misconfig" | "license"`
  - `type FindingSource = "snyk" | "semgrep" | "sonarqube" | "wiz" | "trivy" | "gitguardian"`
  - `normalizeSeverity(source: FindingSource, raw: unknown): FindingSeverity | null`
  - `normalizeStatus(source: FindingSource, raw: { status?: unknown; triage?: unknown; resolution?: unknown; ignored?: unknown }): FindingStatus`
  - `normalizePackage(ecosystem: string | null, name: string | null): string | null`
  - `repoUrnFromUrl(url: unknown): string | null`
  - `normalizeAdvisoryId(raw: string): string`

- [ ] **Step 1: Write the failing tests:**

```ts
expect(normalizeSeverity("sonarqube", "BLOCKER")).toBe("critical");
expect(normalizeSeverity("sonarqube", "CRITICAL")).toBe("high");
expect(normalizeSeverity("sonarqube", "MAJOR")).toBe("medium");
expect(normalizeSeverity("sonarqube", "MINOR")).toBe("low");
expect(normalizeSeverity("sonarqube", "INFO")).toBe("info");
expect(normalizeSeverity("wiz", "INFORMATIONAL")).toBe("info");
expect(normalizeSeverity("snyk", "High")).toBe("high");
expect(normalizeSeverity("semgrep", 7)).toBeNull();

expect(normalizeStatus("semgrep", { status: "open", triage: "ignored" })).toBe("suppressed");
expect(normalizeStatus("semgrep", { status: "fixed" })).toBe("resolved");
expect(normalizeStatus("semgrep", { status: "removed" })).toBe("resolved");
expect(normalizeStatus("semgrep", { status: "ignored" })).toBe("suppressed");
expect(normalizeStatus("semgrep", { status: "open", triage: "muted" })).toBe("suppressed");
expect(normalizeStatus("sonarqube", { status: "RESOLVED", resolution: "FALSE-POSITIVE" })).toBe("suppressed");
expect(normalizeStatus("sonarqube", { status: "RESOLVED", resolution: "WONTFIX" })).toBe("suppressed");
expect(normalizeStatus("sonarqube", { status: "CLOSED", resolution: "FIXED" })).toBe("resolved");
expect(normalizeStatus("sonarqube", { status: "REOPENED" })).toBe("open");
expect(normalizeStatus("wiz", { status: "REJECTED" })).toBe("suppressed");
expect(normalizeStatus("wiz", { status: "IN_PROGRESS" })).toBe("open");
expect(normalizeStatus("snyk", { ignored: true })).toBe("suppressed");
expect(normalizeStatus("snyk", {})).toBe("open");

expect(normalizePackage("npm", "@Scope/Pkg")).toBe("npm:@scope/pkg");
expect(normalizePackage("pip", "Foo_Bar")).toBe("pypi:foo-bar");   // PEP 503: lower-case, runs of -_. → -
expect(normalizePackage(null, "lodash")).toBe("unknown:lodash");
expect(normalizePackage("npm", null)).toBeNull();

expect(repoUrnFromUrl("https://github.com/Acme/Pay.git")).toBe("github:acme/pay");
expect(repoUrnFromUrl("git@github.com:acme/pay.git")).toBe("github:acme/pay");
expect(repoUrnFromUrl("https://gitlab.com/g/sub/proj")).toBe("gitlab:g/sub/proj");
expect(repoUrnFromUrl("https://bitbucket.org/ws/repo")).toBe("bitbucket:ws/repo");
expect(repoUrnFromUrl("https://ghe.corp.example/acme/pay")).toBeNull();  // unknown host → unattributed
expect(repoUrnFromUrl(42)).toBeNull();

expect(normalizeAdvisoryId("cve-2024-1234")).toBe("CVE-2024-1234");
expect(normalizeAdvisoryId("SNYK-JS-LODASH-1018905")).toBe("SNYK-JS-LODASH-1018905");
```

- [ ] **Step 2: Run** `bun test packages/gateway/src/security/findings/normalize.test.ts`. Expected: FAIL
  (the module is missing).
- [ ] **Step 3: Implement.**
  - Ecosystem aliases: `pip`/`pypi` → `pypi`; `npm`/`yarn`/`pnpm` → `npm`; `maven`, `nuget`, `gem`
    (`rubygems` → `gem`), `cargo`, `golang`/`gomod` → `go`, `composer`; anything else lower-cased.
  - The URN's owner and repo are lower-cased (GitHub is case-insensitive). The `.git` suffix and any
    trailing `/` are stripped.
  - Only the hosts `github.com`, `gitlab.com` and `bitbucket.org` map, matching `parseDoraRepoUrn`'s
    providers.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(security): finding normalization helpers`.

### Task 1.3: Per-source projections

**Files:**
- Create: `packages/gateway/src/security/findings/projections.ts`
- Test: `packages/gateway/src/security/findings/projections.test.ts`

**Interfaces:**
- Consumes: Task 1.2.
- Produces:

```ts
export interface SecurityFindingProjection {
  readonly source: FindingSource;
  readonly kind: FindingKind;
  readonly severity: FindingSeverity;        // a null from normalizeSeverity → "info"
  readonly rawSeverity: string | null;
  readonly status: FindingStatus;
  readonly rawStatus: string | null;
  readonly packageKey: string | null;
  readonly packageVersion: string | null;
  readonly fixedVersion: string | null;
  readonly repoUrn: string | null;
  readonly projectRef: string | null;
  readonly filePath: string | null;
  readonly line: number | null;
  readonly rule: string | null;
  readonly confidence: "high" | "medium" | "low" | null;
  readonly exploitSignal: string | null;
  readonly advisoryIds: readonly string[];   // normalized, de-duplicated, sorted
  readonly dedupeKey: string | null;         // kind ∈ {code, misconfig, secret} only
}
export function projectSecurityFinding(item: {
  readonly service: string; readonly type: string; readonly externalId: string;
  readonly metadata: Record<string, unknown>;
}): SecurityFindingProjection | null;
export const PROJECTED_ITEM_TYPES: readonly { service: string; type: string }[];
```

The projection reads **only `item.metadata`**: the fields slice 1 stores after Task 1.5. It must
tolerate rows indexed before Task 1.5, where those fields are absent.

| item (service:type) | kind | projected from metadata |
|---|---|---|
| `snyk:vulnerability` | `vuln`, or `license` when `type === "license"` | `severity`; status from `ignored`; `advisory_ids` (falls back to `[cve_id]`); package from `ecosystem` and `affected_package`; version from `affected_versions[0]`; `fix_version`; `repo_urn` from `remote_repo_url`; `project_ref` = `snyk:<project_id>`; `exploit_maturity` → `exploitSignal`, but only when it is not "No Known Exploit" |
| `semgrep:finding` | `code` | `severity`, `status` + `triage_state`, `file_path`, `line`, `rule_name`, `confidence`, `repo_urn` from `repository_url`, `project_ref` = `semgrep:<repository>` |
| `sonarqube:code_issue` | `code`, only when `metadata.type === "VULNERABILITY"`; otherwise `null` | `severity`, `status` + `resolution`, `file_path`, `line`, `rule`, `repo_urn` from `scm_url`, `project_ref` = `sonarqube:<project_key>` |
| `wiz:issue` | `misconfig` | `severity`, `status`, `source_rule_id` → `rule`, `project_ref` = `wiz:<project_ids[0]>`, `repo_urn` from `repo_url` when present |

`dedupeKey` for `code` is `${repoUrn}|${filePath}|${rule}|${line ?? ""}`, and **`null` whenever
`repoUrn`, `filePath` or `rule` is null**. For Wiz `misconfig` it is
`wiz|${entity_id}|${source_rule_id}`, or `null` when either is missing, so two cloud resources never
collapse. For a `null` key, Task 1.6 groups the row alone.

`projectRef` is `null`, never `"snyk:"` or `"semgrep:null"`, when the project or repo field is missing
or empty.

- [ ] **Step 1: Write the failing tests.** One test per source with a realistic metadata fixture,
  asserting the full projection object. Then:
  - `sonarqube BUG and CODE_SMELL project to null`.
  - `snyk with no advisory_ids falls back to cve_id`. With `{ cve_id: "cve-2024-1" }`, the result is
    `["CVE-2024-1"]`.
  - `snyk exploit_maturity "No Known Exploit" gives exploitSignal null`.
  - `projections never throw on malformed metadata`. Loop over every entry in `PROJECTED_ITEM_TYPES`
    with metadata `{ severity: 5, advisory_ids: "x", line: "ten", affected_versions: {} }` and assert it
    does not throw, and that the result is `null` or has `severity === "info"` and `line === null`.
  - `an unprojected type returns null`: `{ service: "github", type: "pr" }`.
  - `dedupeKey is null without a repo or file, and wiz keys on entity`: a Semgrep row without
    `repository_url` gives `dedupeKey === null`. Two Wiz rows with the same rule on different
    `entity_id` give different keys.
  - `projectRef is null when the project field is empty`.
- [ ] **Step 2: Run** `bun test packages/gateway/src/security/findings/projections.test.ts`. Expected:
  FAIL.
- [ ] **Step 3: Implement.** Use a `Record<string, (meta) => SecurityFindingProjection | null>` keyed by
  `"service:type"`. Each projector stays under ~40 lines; split into
  `security/findings/projections-<source>.ts` files if `projections.ts` would pass 300 lines.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(security): project scanner items into findings`.

### Task 1.4: The store, hooked into item upsert and delete

**Files:**
- Create: `packages/gateway/src/security/findings/finding-store.ts`
- Modify: `packages/gateway/src/index/item-store.ts`:
  - In `upsertIndexedItem`, call `syncSecurityFindingFromItem` right after `syncGraphFromIndexedItem`.
  - In `deleteOneItem`, call `deleteSecurityFindingsForItems(db, [id])`.
  - In `deleteAllItemsForService`, call `deleteSecurityFindingsForService(db, service)` inside the
    existing transaction.
  - The file stays under 500 lines.
- Test: `packages/gateway/src/security/findings/finding-store.test.ts`

**Interfaces:**
- Consumes: Task 1.3, and `itemPrimaryKey` (`index/item-key.ts`).
- Produces:
  - `syncSecurityFindingFromItem(db: Database, row: { service: string; type: string; externalId: string; metadata: Record<string, unknown> }, nowMs: number): boolean`.
    It returns `true` when a finding row was upserted, and `false` when the projection was `null`.
    It projects, then upserts or deletes. When the projection is `null`, it deletes any existing
    finding for that item: a SonarQube issue whose type changed must leave.
  - `deleteSecurityFindingsForItems(db: Database, itemIds: readonly string[]): void`
  - `deleteSecurityFindingsForService(db: Database, service: string): void`
  - `countSecurityFindings(db: Database): number`, a test and diagnostic helper.
- The upsert keeps `first_seen` on conflict, sets `last_seen = nowMs`, and sets `resolved_at = nowMs`
  on a transition into `resolved`. It clears `resolved_at` on a transition back to `open`. Advisory rows
  for the item are replaced: a delete, then inserts.

- [ ] **Step 1: Write the failing tests.** Use a real migrated SQLite DB from `migrated-db-template.ts`,
  and drive everything through `upsertIndexedItem` / `deleteItemByServiceExternal` /
  `deleteAllItemsForService`, not the store directly.
  - `a snyk item upsert writes one finding and its advisories`.
  - `re-upsert keeps first_seen and moves status`:
    1. upsert at t=1000 with status open
    2. upsert at t=2000 with `ignored: true`
    3. assert `status = 'suppressed'`, `first_seen = 1000`, `last_seen = 2000`
    4. upsert again open, then `resolved`, and assert `resolved_at` is set
    5. upsert `resolved` again later, and assert `resolved_at` is unchanged
    6. reopen, and assert `resolved_at` is NULL
  - `a sonarqube issue that stops being a VULNERABILITY loses its finding`.
  - `delete paths remove findings and advisories`: one item via `deleteItemByServiceExternal`, then a
    whole service via `deleteAllItemsForService`. Both tables are empty for those ids.
  - `a non-security item upsert writes nothing`: a `github:pr` item.
- [ ] **Step 2: Run** `bun test packages/gateway/src/security/findings/finding-store.test.ts`. Expected:
  FAIL.
- [ ] **Step 3: Implement.**
  - Use `dbRun` for every write. The upsert and the advisory replace run in one `db.transaction`. When
    the caller is already inside a transaction (`db.inTransaction`), just run the statements.
  - The `INSERT … ON CONFLICT(item_id) DO UPDATE` keeps `first_seen`. On insert,
    `resolved_at = status === 'resolved' ? nowMs : null`. On update:

    ```sql
    resolved_at = CASE WHEN excluded.status = 'resolved'
                         THEN COALESCE(security_finding.resolved_at, excluded.last_seen)
                       WHEN excluded.status = 'open' THEN NULL
                       ELSE security_finding.resolved_at END
    ```

  - `nowMs` is the row's required `syncedAt` (`item-store.ts:90`).
  - `deleteSecurityFindingsForItems` returns at once for an empty array, and deletes in chunks of 500
    bound parameters.
  - In `deleteOneItem` the argument is its `primaryKey`.
- [ ] **Step 4: Run** the new test, `bun test packages/gateway/src/index`, and
  `bun test packages/gateway/src/connectors/snyk-sync.test.ts packages/gateway/src/connectors/semgrep-sync.test.ts packages/gateway/src/connectors/sonarqube-sync.test.ts packages/gateway/src/connectors/wiz-sync.coverage.test.ts`.
  Expected: PASS (the existing syncs are unaffected).
- [ ] **Step 5: Commit** `feat(security): findings follow item upserts and deletes`.

### Task 1.5: Widen the Snyk, SonarQube and Wiz syncs; parse `[security.project_repos]`

**Files:**
- Modify:
  - `packages/gateway/src/connectors/snyk-issue-mapping.ts`: the context and metadata.
  - `packages/gateway/src/connectors/snyk-sync.ts`: carry each project's `name`, `origin`,
    `remoteRepoUrl` and `type` (ecosystem) from `/v1/org/<id>/projects` into `SnykMappingContext`.
  - `packages/gateway/src/connectors/sonarqube-issue-mapping.ts`: `resolution`, `scm_url`.
  - `packages/gateway/src/connectors/sonarqube-sync.ts`: one `api/project_links/search?projectKey=` call
    per project per sync, the `scm` link → `scm_url`. It is cached for the pass.
  - `packages/gateway/src/connectors/wiz-issue-mapping.ts` and `wiz-sync.ts`: `repo_url` and
    `entity_id`, only when the GraphQL query selects them. Verify the query, and widen it if the
    vendor schema has a repo field on the entity.
  - **Sync filters:**
    - `snyk-sync.ts:20` sends `ignored: false`, so ignored issues are never fetched. Drop that filter so
      they sync and map to `suppressed`.
    - `sonarqube-sync.ts` sends `statuses: OPEN_STATUSES` (`OPEN,CONFIRMED,REOPENED`). Add `RESOLVED`
      (and `CLOSED` if the API accepts it with the other statuses) so `resolution` populates.
    - Nothing outside the connectors reads these items as "open". A grep found only the catalog,
      embedding routing, rebody and the rate limiter. So widening is safe, and the items keep their
      status in metadata.
  - SonarQube batches `/api/issues/search` 50 project keys at a time (`sonarqube-sync.ts:193`). Pass
    `scmUrlByProjectKey: ReadonlyMap<string, string>` into the mapping and look up each issue's
    `project`. It is never one URL per batch.
  - `packages/gateway/src/config/nimbus-toml/audit-security-user.ts`: the `[security.project_repos]`
    table.
- Test, all new files: `snyk-issue-mapping.widen.test.ts`, `sonarqube-issue-mapping.widen.test.ts`,
  `wiz-issue-mapping.widen.test.ts`, `config/nimbus-toml.security-project-repos.test.ts`.

**Interfaces:**
- Produces, in Snyk metadata: `advisory_ids: string[]` (every value under every key of
  `issueData.identifiers` **except `CWE`**, normalized; when that yields nothing, the issue's own `id`,
  e.g. `SNYK-JS-…`), `ecosystem: string | null`, `ignored: boolean`,
  `exploit_maturity: string | null`, `project_name`, `project_origin`, `remote_repo_url`. `cve_id` is
  kept for existing readers.
- Produces, in SonarQube metadata: `resolution: string | null`, `scm_url: string | null`.
- Produces, in config: `securityProjectRepos: Readonly<Record<string, string>>` on the parsed security
  config.
  - The key is `"<source>:<id>"`, unquoted. Verify whether `forEachSectionEntry`
    (`config/nimbus-toml/shared.ts`) unquotes keys, and unquote explicitly if it doesn't.
  - The value must pass `parseDoraRepoUrn` with provider `github`, `gitlab` or `bitbucket`. It is
    stored normalized as `${provider}:${providerId.toLowerCase()}`, matching `repoUrnFromUrl`.
- **Verify against the vendor docs before coding (spec §8):** Snyk v1 project fields (`origin`,
  `remoteRepoUrl`, `type`) and aggregated-issue fields (`isIgnored`, `issueData.exploitMaturity`);
  SonarQube `api/project_links/search`. Cite the doc URL in the commit message. If a field doesn't
  exist, drop it and note it in the PR.

- [ ] **Step 1: Write the failing tests:**
  - `snyk maps every identifier into advisory_ids`. `identifiers: { CVE: ["CVE-1","CVE-2"], CWE: ["CWE-79"], GHSA: ["GHSA-x"] }` gives `["CVE-1","CVE-2","GHSA-x"]`. CWE is a weakness class, not an advisory, so it is excluded.
  - `snyk carries project origin, repo url and ecosystem from context`.
  - `snyk isIgnored true gives ignored true`.
  - `snyk with only CWE identifiers falls back to the issue id`.
  - `snyk sync no longer filters ignored issues` (the request body) and
    `sonarqube sync requests resolved issues` (the `statuses` parameter).
  - `sonarqube maps scm_url per issue project across a 2-project batch`.
  - `sonarqube carries resolution and scm_url`.
  - `wiz carries repo_url only when present`.
  - `parses [security.project_repos]`: `"snyk:abc" = "github:acme/pay"` gives
    `{ "snyk:abc": "github:acme/pay" }`.
  - `rejects an invalid URN value`: `"snyk:abc" = "nope"` throws a config error whose message includes
    `security.project_repos` and `snyk:abc`. `"jenkins:x"` is rejected too (not a repo forge).
  - `normalizes the URN case`: `"github:Acme/Pay"` is stored as `"github:acme/pay"`.
- [ ] **Step 2: Run** the four new test files. Expected: FAIL.
- [ ] **Step 3: Implement.** For the TOML table, use the parser's existing section helpers
  (`forEachSectionEntry`) for a `[security.project_repos]` header with quoted keys.
- [ ] **Step 4: Run** the new tests plus the existing sync tests from Task 1.4, Step 4. Expected: PASS.
- [ ] **Step 5: Commit** `feat(connectors): snyk/sonarqube/wiz keep the fields findings need`.

### Task 1.6: Read API with read-time attribution and merging

**Files:**
- Create: `packages/gateway/src/security/findings/finding-query.ts`
- Test: `packages/gateway/src/security/findings/finding-query.test.ts`

**Interfaces:**
- Consumes: Tasks 1.1–1.5.
- Produces:

```ts
export interface FindingRow { /* the security_finding columns in camelCase, with `package` named `packageKey` (as in Task 1.3), plus advisoryIds: string[], effectiveRepoUrn: string | null */ }
export interface FindingGroup {
  readonly groupKey: string;                 // vuln: "<lowest CVE or advisory>|<package>|<repo>"; else dedupeKey
  readonly members: readonly FindingRow[];   // sorted by source, then itemId
  readonly sources: readonly FindingSource[];// distinct, sorted
  readonly severity: FindingSeverity;        // max over members
  readonly firstSeen: number;                // min over members
  readonly effectiveRepoUrn: string | null;
}
export function listFindingGroups(db: Database, opts: {
  readonly projectRepos: Readonly<Record<string, string>>;
  readonly repoUrns?: readonly string[];     // filter on effectiveRepoUrn; undefined = all
  readonly includeSuppressed?: boolean;      // default false; resolved never included
}): readonly FindingGroup[];
```

- `effectiveRepoUrn = repo_urn ?? projectRepos[project_ref] ?? null`.
- **Merging:**
  - Vulnerability and license rows with a non-null `effectiveRepoUrn` **and** a non-null `packageKey`
    merge by union-find.
    - The edge requires the same `packageKey` and the same `effectiveRepoUrn`.
    - It also requires that the rows share any `CVE-*` id, or, **only when neither row has any `CVE-*`
      id**, any other advisory id (spec §9.1).
    - A row with no advisory ids never merges.
  - `opts.repoUrns` values are lower-cased the same way before filtering.
  - Rows that can't merge, or have no key, get `groupKey` = `item:<item_id>`.
  - Every other row groups by `dedupe_key`, or by its own `item_id` when that is NULL.
  - A NULL-repo vulnerability row is a group of one.
  - The result is deterministic: groups are sorted by `groupKey`.

- [ ] **Step 1: Write the failing tests:**
  - `a CVE reported by snyk and trivy on the same package and repo is one group`. Seed rows directly
    with SQL inserts through `dbRun`; the Trivy source needs no connector here. Assert
    `sources = ["snyk","trivy"]` and `severity` is the max of the two.
  - `merging is order independent`. A has `[CVE-1, CVE-2]` and B has `[CVE-2]`. Insert A then B, and
    separately B then A; both give one group with the same `groupKey`. Add C `[CVE-1]`: A, B and C are
    one group (transitive).
  - `a NULL repo never merges with an attributed finding`.
  - `rows with different CVEs sharing only a GHSA id do not merge`: `[CVE-1, GHSA-x]` with
    `[CVE-2, GHSA-x]` gives two groups, and `[CVE-1, GHSA-x]` with `[GHSA-x]` gives two groups. Two rows
    `[GHSA-x]` and `[GHSA-x]` give one.
  - `a NULL package never merges`.
  - `two wiz issues with the same rule on different entities stay two groups`.
  - `project_repos attributes a snyk row and enables the merge`.
  - `suppressed rows are excluded unless includeSuppressed, resolved always excluded`.
  - `repoUrns filters on the effective repo`.
- [ ] **Step 2: Run** `bun test packages/gateway/src/security/findings/finding-query.test.ts`. Expected:
  FAIL.
- [ ] **Step 3: Implement.** Use two queries: findings and advisories for the candidate rows. Merge in
  memory. The `groupKey`'s advisory part is the lexically lowest `CVE-*` id in the merged group when any
  exists, else the lexically lowest advisory id.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(security): grouped findings with read-time attribution`.

### Task 1.7: Backfill at boot, docs and PR

**Files:**
- Create: `packages/gateway/src/security/findings/finding-backfill.ts`
- Modify: `packages/gateway/src/platform/assemble/index-boot.ts`: call
  `backfillSecurityFindings(db)` in `openGatewaySqlite`, after the schema is ensured, inside a
  `try/catch` that logs through `logger?.error`. No other post-open backfill exists to copy.
- Modify: `docs/architecture.md` (a "Security findings store" subsection: the table, the projection
  hook, read-time merge rules, and the NULL-repo bound), `docs/CHANGELOG.md`, `docs/roadmap.md` (the
  "Last updated" line; a progress note under Phase 12 Wave 1).
- Test: `packages/gateway/src/security/findings/finding-backfill.test.ts`

**Interfaces:**
- Produces: `backfillSecurityFindings(db: Database, opts?: { batchSize?: number; nowMs?: number }): { projected: number }`.
  - It selects items whose `(service, type)` is in `PROJECTED_ITEM_TYPES` and that have no
    `security_finding` row (`LEFT JOIN … WHERE f.item_id IS NULL`).
  - It uses **keyset pagination**: `AND i.id > ? ORDER BY i.id LIMIT ?`, in batches of `batchSize`
    (default 500). Every candidate is visited once, even when its projection is `null` (SonarQube
    bugs and smells). A plain re-query would loop forever.
  - `item.metadata` is parsed safely; `null` or malformed JSON becomes `{}`.
  - Each batch is one transaction, through `syncSecurityFindingFromItem`. It is idempotent.

- [ ] **Step 1: Write the failing tests:**
  - `backfill projects pre-existing items once`. Insert items with raw SQL, bypassing the hook, then run
    the backfill twice. The first run gives `projected` = the count; the second gives 0.
  - `backfill handles more items than one batch`: `batchSize: 2` with 5 items.
  - `backfill terminates when projections are null`: `batchSize: 2`, 5 SonarQube `BUG`/`CODE_SMELL`
    rows and 1 `VULNERABILITY` row give `{ projected: 1 }`.
  - `backfill treats malformed metadata as empty`.
  - `backfill tolerates a pre-upgrade snyk row without advisory_ids or ecosystem`. It projects with
    `advisoryIds` from `cve_id` and `packageKey` `unknown:<name>`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the backfill and the boot call.
- [ ] **Step 4: Run** `bun test packages/gateway/src/security packages/gateway/src/index packages/gateway/src/platform/assemble`,
  then the local coverage method (Istanbul preloads; see the `coverage-floor` memory) over
  `packages/gateway/src/security/findings/*.test.ts`. Expected: every new file ≥85% line / ≥80% branch.
- [ ] **Step 5: Run** `bun run preflight:fast`. Expected: `preflight PASSED`.
- [ ] **Step 6: Commit, push, open the PR** titled `feat(security): a normalized findings store
  (V116)`. Before opening, run `git diff origin/main...HEAD --stat` and **remove `docs/superpowers/`
  from this PR's branch.** Cut the PR from a branch that excludes the spec and plan commits, or delete
  both files in a final commit; the squash takes the net diff. Turn on auto-merge
  (`gh pr merge --squash --auto`) and resolve CodeRabbit threads.

---

## Slices 2–9 (task level; each expanded to steps before it starts)

Each slice is one PR (except where noted). Each depends on the slices before it.

**Slice 2: `nimbus security <target>`** (spec §5.2, §10 findings 4/5/9/15/17, §11.7)
- 2.1 A ranking module (`security/findings/rank.ts`): the score formula, named constants and tie
  breaks, plus the "reason" line per group. Tests pin the order on a fixture.
- 2.2 Service attribution through `buildServiceViews`, to every claimant. Shared-repo labelling.
  Ownership through `servicecatalog/file-owner-lookup.ts`.
- 2.3 The agent (`agents/security.ts`): the `SynthInput` kind `security`, the deterministic renderer,
  and `RESERVED_HEADINGS_BY_KIND` (`## Top findings`, `## Unattributed`, `## Coverage`, `## Gaps`) with
  `## Summary` synthesizable. The non-reserved `## By service` and `## Fixable now` sections from spec
  §5.2 are rendered too. Untrusted text is sanitized. The I31 disclosure test passes.
- 2.4 IPC `agents.security` (a handler under `ipc/agents-rpc/`, routing, LAN classification as for
  excellence), plus the CLI (the `security.ts` parser reserves `scan|help|triage`, plus the flags,
  `--json`, the help text and the `--service` hint). An e2e test asserts no egress row is written
  during the command (acceptance criterion 1).

**MCP-servers PR A: the GitGuardian connector** (in `nimbus-agent/nimbus-mcp-servers`; before slice 4)
- Three read tools plus `gitguardian_get`. Matched values, partial matches and hashes are stripped
  inside the server, in every tool. A test asserts it. Self-hosted base URLs are HTTPS-only with
  same-origin redirects. Release it, then the gateway pin moves in slice 4.

**Slice 3: Trivy** (spec §5.3, §10 finding 1/18, §11.5/11.6)
- 3.1 The connector registration (service `trivy`, no Vault key, an auth state of binary + canConfine).
  It joins `LOCAL_ONLY_SYNC_SERVICES`.
- 3.2 The runner (`connectors/lazy-mesh/trivy-runner.ts`), on the `iac-cost-runner.ts` pattern:
  - the policy prefix is `com.nimbus.trivy.`
  - two children, both `write: []`
  - the per-run env covers `HOME`/`XDG_*`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`TRIVY_CACHE_DIR`
  - the cache sits beside `sandboxDir`
  - the DB moves into place atomically after a symlink check
  - stderr is discarded
  - it is tested under Linux seccomp
- 3.3 `egress/trivy-egress.ts` (`sourceType: "sync"`, a direct `appendEgressEntry`, fail-closed, only
  before the DB download), and the `[trivy] offline` mode.
- 3.4 Repo discovery under `[[filesystem.roots]]` (`origin`, else the first remote), the `trivy:finding`
  mapping, and the projection (`vuln`/`misconfig`). The secret scanner is off. Acceptance criterion 7
  is tested: refuse when the sandbox can't confine.

**Slice 4: GitGuardian (gateway)**: `gitguardian-sync.ts`, the mapping with a second secret-drop pass,
the projection (`secret`, `dedupe_key` = the incident id), the pin move, and the two-layer secret-drop
test (acceptance criterion 3).

**MCP-servers PR B: the triage tools** (before slice 5): `semgrep` triage set-status,
`sonarqube_hotspot_get` and hotspot change-status, `gitguardian` resolve/reopen. Each takes the target
status, so the inverse is the same tool.

**Slice 5: hotspots and triage**
- 5.1 The SonarQube hotspot read pass (`security_hotspot`) and its projection.
- 5.2 The three write rows in `connector-writes/security.ts`, with `HITL_REQUIRED_BACKING`, the
  regenerated manifest, reversibility through the same tool with `before.captures`, and wave assignment.
- 5.3 The agent-door exclusion in `agent-door.ts`, plus the I58 doc and test.
- 5.4 `buildSecurityTriageExecutor` in `engine/run-ask.ts` with the before-state runner,
  `delegation: undefined` and `humanOnlyConsent`. D39(e) and D40(b) are updated in the same commit.
- 5.5 IPC `security.triage` (`FORBIDDEN_OVER_LAN`, `requireOwnerKind`, off Tauri/HTTP/MCP, refused in a
  demo root, lookup by `connectorWriteByActionType`), plus the `nimbus security triage` CLI.
  Acceptance criterion 4 is tested on both entry points.

**MCP-servers PR C (only if needed): `github_issue_search`** (before slice 7). Check first whether
`github_issue_list` filters by repo, state and text.

**Slice 6: bot PRs and imports**
- 6.1 Watched repos: declared and catalog service GitHub URNs, plus `[github] watch_repos`.
- 6.2 The bot-PR pass: Dependabot and Renovate searches, the 365-day first run, a direct detail fetch for
  open bot PRs when `head_sha` is missing or `updated_at` has advanced, the `dependency_bump` parse, and
  `head_sha` + `dependency_bump` added to `carryForwardPrKeys`. `github-sync.ts` is at its 1142 baseline,
  so the new pass goes in a new file `connectors/github-bot-prs.ts`, and any lines added to
  `github-sync.ts` are offset in the same file.
- 6.3 The `code_import` extraction in filesystem v2: JS/TS and Python, subpath and name normalization,
  in a new file next to `filesystem-v2-sync.ts`.

**Slice 7: `nimbus deps update`**
- 7.1 The `github.deps.read` action type: a non-HITL read, statically confined, through a read-only
  `ToolExecutor` with `makeEgressSink` and `NEVER_ASKED_CONSENT`, guarded in `connectors/registry.ts`
  to the issue tool. `source_repo_url` is validated (`github.com` only, not GHES, not a watched repo).
- 7.2 Ecosystem-aware version comparison (semver, PEP 440, Go), fail-closed.
- 7.3 The agent: sections 1–7 and the risk score. Brief kind `deps_update`, with reserved `## Gaps`
  and verdict facts, and the interleaved disclosures.
- 7.4 IPC `agents.depsUpdate` (`requireOwnerKind`, `FORBIDDEN_OVER_LAN`, off HTTP/MCP/fleet, forced
  offline in a demo root), plus the CLI with `--offline` and an upstream-call cap of 5. Acceptance
  criterion 5.

**Slice 8: `deps-watch` and `audit-history`**
- 8.1 A watch-marker table (V117) keyed by `item_id`, holding `evaluated_at` and `to`.
- 8.2 The watcher: index-only scoring, `[deps] watch_threshold` (default 0.6) parsed in `nimbus.toml`, open-at-first-sight PRs only, a first-run cap of 10 plus a summary
  line, and a local briefing entry labelled by team. Acceptance criterion 6.
- 8.3 `nimbus deps audit-history <pkg>`.

**Slice 9: scorecard lane and close-out**
- 9.1 The excellence `security` lane: display-only, with "no scanner data" for an uncovered service.
- 9.2 Docs: `architecture.md`, `cli-reference.md`, the Phase 12 roadmap rows ticked with dates (the
  application-security rows; the other waves stay open), `SECURITY-INVARIANTS.md` updates already made
  in slices 5 and 7, `CHANGELOG`, and `CLAUDE.md`/`GEMINI.md` status.
- 9.3 Delete `docs/superpowers/specs/2026-12-13-phase12-appsec-design.md` and this plan from the branch.

## Spec coverage (section → task/step)

- §5.1 store: Task 1.1 (S1–3). §5.1 projections: 1.3 (S3). §5.1 hook: 1.4 (S3). §5.1 backfill: 1.7
  (S3). §5.1 attribution and `project_repos`: 1.5 (S3) and 1.6 (S3).
- §9.1 and §10 finding 11 (merging): 1.6 (S1, S3). §10 finding 6 (widen syncs): 1.5 (S1–3). §10 finding
  14 (Sonar scope): 1.3 (S1, S3).
- §5.2: slice 2. §5.3: slices 3 and 4, and PR A. §5.4: slice 5 and PR B. §5.5: slice 6. §5.6: slice 7.
  §5.7: slice 8. §5.8: slice 9.1.
- §10 and §11 security classifications: slice 5.2–5.5, slice 7.1 and 7.4, slice 3.2–3.3.
- §6 acceptance criteria:
  - AC1: 2.4.
  - AC2: 1.6 (S1) at the store level; end-to-end in 3.4.
  - AC3: slice 4.
  - AC4: 5.5.
  - AC5: 7.4.
  - AC6: 8.2.
  - AC7: 3.4.

**Approval:** Antigravity approved this plan on its second pass (APPROVED WITH FIXES, 2026-12-13).
Its three minor fixes are applied inline above.
