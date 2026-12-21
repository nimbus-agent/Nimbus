# Customer-Data Guard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mark customer data in the index, keep salted fingerprints of it, hide customer identifiers from every non-owner connection, block commits that contain it, and escalate mail sends that contain it.

**Architecture:** A new `packages/gateway/src/guard/` subsystem owns marking, fingerprints (schema V119), matching and masking. Masking sits at the two gateway write boundaries (IPC `ClientSession.writeOutbound`, HTTP `fetch` return). Overrides and reveals are gateway-internal HITL actions run through `ToolExecutor.gate()` under `humanOnlyConsent` with a typed confirmation. The CLI gets `nimbus guard`.

**Tech Stack:** Bun 1.4, TypeScript strict, bun:sqlite, `@noble/hashes/blake3.js`, Biome.

**Spec:** `docs/superpowers/specs/2026-12-21-customer-data-guard-design.md` (approved by Antigravity 2026-12-21). One correction applies: the spec's `ACTION_PROPOSABILITY` / `denied("gateway_internal")` does not exist. Agents can only propose connector-write rows (`connectors/connector-writes/agent-door-runtime.ts`, `ERR_CAPTURE_ACTION_NOT_PROPOSABLE`), so `guard.allow` / `guard.reveal` are unproposable by construction; Task 8 pins that with a test instead of a table entry.

## Delivery: four PRs, in order

Each slice is its own branch from `main` (`dev/asaf/guard-<n>-<topic>`), its own PR and its own docs. The spec and this plan stay on `dev/asaf/customer-data-guard` and never land on `main`.

| Slice | PR | Tasks |
|---|---|---|
| 1 | `feat(guard): mark customer data and keep salted fingerprints of it` | 1–5 |
| 2 | `feat(guard): hide customer identifiers from agents (I67)` | 6–9 |
| 3 | `feat(guard): block commits that contain customer data` | 10–11 |
| 4 | `feat(guard): escalate mail sends that contain customer data` | 12 |

## Global Constraints

- Non-negotiables in `CLAUDE.md`: no `any`, HITL structural in the executor, no plaintext secrets, `path.join`/`os.tmpdir`, platform equality.
- New invariant **I67** lands in slice 2 (the highest live is I66), with the triple rule: wiring, `docs/SECURITY-INVARIANTS.md` and `packages/gateway/src/security-invariants/i67-*.test.ts` in the same commit.
- Schema **V119** (`CURRENT_SCHEMA_VERSION` 118 → 119, `index/local-index.ts:298`), as one `simpleStep(118, 119, …)` in `index/migrations/steps-v114-plus.ts`.
- Vault key `guard.fingerprint.salt`: 32 random bytes, base64. It is ensured at boot and fails closed, like `chatops/channel-salt.ts`. `nimbus panic` does not rotate it.
- Hash: `blake3(salt ‖ kind ‖ 0x00 ‖ normalized-utf8)`, stored as a 32-byte BLOB.
- Candidate rules, exact:
  - email: lower-cased.
  - phone: 9–15 digits after removing spaces, `.`, `-`, `(`, `)` and a leading `+`.
  - name: 2–3 capitalized words, lower-cased and single-spaced, taken at fingerprint time ONLY from `metadata.customer_name`, `metadata.source_author_name`, `metadata.person_name`, the Gmail `From` display name and the Outlook sender display name.
  - text: every run of 8 consecutive words (lower-cased, punctuation stripped, whitespace collapsed) from title + body.
- Customer services, whole: `zendesk`, `intercom`, `salesforce`, `hubspot`, `pipedrive`, `stripe`. Email and chat services: `gmail`, `outlook` (type `email`), `slack`, `teams`, `discord` (type `message`).
- Public webmail domains, never own: `gmail.com`, `googlemail.com`, `outlook.com`, `hotmail.com`, `live.com`, `yahoo.com`, `icloud.com`, `me.com`, `proton.me`, `protonmail.com`, `aol.com`, `fastmail.com`, and any domain matching `gmx.*`.
- Stand-in format: `<customer-email-N>`, `<customer-phone-N>`, `<customer-name-N>`, where N starts at 1 per response and the same value gets the same N. Recognizer regex: `/<customer-(email|phone|name)-\d+>/`.
- Typed confirmations, exact: `allow this commit` (guard.allow), `reveal to agents` (guard.reveal), `send customer data` (mail escalation).
- Owner gating only through `ipc/_lib/owner-kinds.ts` (`isOwnerWriteKind`, `isOwnerReadKind`); never an inline `"cli"`/`"ui"` comparison (I63 drift test).
- Files must be under 500 lines. `executor.ts` (1943), `item-store.ts` (465, not baselined), `server.ts` and `http-server.ts` get one call each into new `guard/` modules.
- Every PR runs `bun run preflight:fast` plus the touched suites, checks that each committed `.ts` blob is Biome-formatted, and updates the five core docs. `CLAUDE.md` and `GEMINI.md` currently say I1–I65 and V116 while the code is at I66 and V118: re-derive both lists.

## Review Focus

1. **A huge response to an agent** (a 5 MB `index.search` result). Masking must finish and must not run one DB query per candidate. Task 6 tests a 2,000-candidate response and asserts a single batched lookup.
2. **A customer email in a different case or wrapped in `<>`** (`Jane@X.com`, `<jane@x.com>`) is still masked and matched. Task 2 tests it.
3. **A commit that only deletes lines containing customer data** passes, because only added lines are checked. Task 11 tests it.
4. **A gateway that started before V119 is built.** Agents still get masked results once the backfill finishes, and get unmasked ones before that. Task 5 states and tests the order: the boot backfill runs before the IPC server accepts connections.
5. **The owner's own CLI or desktop gets an unmasked result while an agent connected at the same moment gets a masked one.** Task 7 tests two concurrent sessions.

---

## Slice 1: marking and fingerprints (PR 1)

### Task 1: V119 tables and the fingerprint salt

**Files:**
- Create: `packages/gateway/src/index/guard-v119-sql.ts` (copy the shape of `index/deps-watch-marker-v117-sql.ts`)
- Modify: `packages/gateway/src/index/migrations/steps-v114-plus.ts`, `packages/gateway/src/index/local-index.ts:298`
- Create: `packages/gateway/src/guard/guard-salt.ts`
- Modify: the boot site that has the Vault (find where `bootChatopsIntoAssembly` is called in `platform/assemble.ts:~1036`; add one `await ensureGuardSalt(vault)` beside it, before the IPC server starts)
- Test: `packages/gateway/src/index/migrations/guard-v119.test.ts`, `packages/gateway/src/guard/guard-salt.test.ts`

**Interfaces:**
- Produces:
  - `GUARD_V119_SQL`
  - `GUARD_V119_DESCRIPTION`
  - `GUARD_FINGERPRINT_SALT = "guard.fingerprint.salt"`
  - `ensureGuardSalt(vault: NimbusVault): Promise<Uint8Array>`

V119 tables:
- `guard_fp(hash BLOB NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('email','phone','name','text')), item_id TEXT NOT NULL, PRIMARY KEY(hash, kind, item_id))`, plus `CREATE INDEX guard_fp_item ON guard_fp(item_id)`.
- `guard_common(hash BLOB PRIMARY KEY)`.
- `guard_reveal(item_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, revealed_at INTEGER NOT NULL)`. Deliberate delta from the spec: no `revealed_by` column; the only approver is the local owner, and the `guard.reveal` audit row records the approval.
- `guard_allow(repo_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`.
- `guard_own_address(address TEXT PRIMARY KEY, source TEXT NOT NULL)`.
- `guard_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)`.

None of them has a foreign key; the delete paths clean up (Task 4).

- [ ] **Step 1: Write the failing tests.**
  - `guard-v119.test.ts`:
    - `"the schema constant and the registered chain reach 119"`: `CURRENT_SCHEMA_VERSION` is `119` and `maxRegisteredIndexedSchemaVersion()` is `119`.
    - `"a DB at 118 upgrades to 119 with the six guard tables"`: run `runIndexedSchemaMigrations(db, 118)`, then the full chain. `sqlite_master` lists `guard_fp`, `guard_common`, `guard_reveal`, `guard_allow`, `guard_own_address` and `guard_meta`. An insert into `guard_fp` with `kind = 'ssn'` throws.
  - `guard-salt.test.ts` (fake in-memory `NimbusVault`):
    - `"a missing salt is created once and then reused"`: two calls return equal 32-byte arrays, and `vault.set` is called once.
    - `"an invalid stored salt is replaced"`.
    - `"a failed vault write throws"`.
- [ ] **Step 2: Run them and see them fail.** `bun test packages/gateway/src/index/migrations/guard-v119.test.ts packages/gateway/src/guard/guard-salt.test.ts` (FAIL: module not found).
- [ ] **Step 3: Implement** the SQL file and the step, raise the constant, and add `ensureGuardSalt`, mirroring `ensureChannelSalt` but returning bytes. Wire the boot call. Fix any test that pins the schema version to 118 (`git grep -n "118" -- '*.test.ts' | grep -i schema`).
- [ ] **Step 4: Run them and see them pass,** plus `bun test packages/gateway/src/index/migrations`.
- [ ] **Step 5: Commit.** `feat(guard): V119 guard tables and the fingerprint salt`.

### Task 2: candidate extraction and hashing

**Files:**
- Create: `packages/gateway/src/guard/extract.ts`, `packages/gateway/src/guard/guard-hash.ts`
- Test: `packages/gateway/src/guard/extract.test.ts`, `packages/gateway/src/guard/guard-hash.test.ts`

**Interfaces:**
- Produces:
  - `type GuardKind = "email" | "phone" | "name" | "text"`
  - `interface Candidate { kind: GuardKind; norm: string; start: number; end: number }` (`start` and `end` are offsets in the input string, used by masking)
  - `extractIdentifiers(text: string): Candidate[]`: emails and phones always. Names are 2–3 capitalized words, as CANDIDATES only; they match only if fingerprinted from a name field.
  - `extractNameFields(values: readonly string[]): Candidate[]`: names from known name fields, any capitalization.
  - `extractTextRuns(text: string): Candidate[]`: 8-word runs.
  - `guardHash(salt: Uint8Array, kind: GuardKind, norm: string): Uint8Array`

- [ ] **Step 1: Write the failing tests.** Every case below goes into `extract.test.ts` / `guard-hash.test.ts`:
  - `extractIdentifiers("Mail Jane@X.com or <jane@x.com>")` gives two email candidates, both `norm` `"jane@x.com"`, with `start`/`end` covering the address without the `<>`.
  - `extractIdentifiers("call +1 (415) 555-0100 now")` gives one phone, `norm` `"14155550100"`. `"order 12345678"` (8 digits) gives no phone. A 16-digit run gives no phone.
  - `extractIdentifiers("Jane Doe wrote")` gives a name candidate `"jane doe"`. `extractIdentifiers("Please Let Me Know")` gives a candidate `"please let me"` and others, which do no harm because names only match fingerprints made from name fields.
  - `extractNameFields(["Jane  DOE"])` gives `"jane doe"`. `extractNameFields(["Cher"])` gives nothing (a single word).
  - `extractTextRuns("One two three four five six seven eight nine.")` gives 2 runs. The first `norm` is `"one two three four five six seven eight"`. A text of 7 words gives none.
  - `guardHash`: the same inputs give equal 32-byte hashes. A different kind with the same norm gives a different hash, and so does a different salt.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement** with plain regexes. The email regex is `[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`. The hash input is `salt ‖ utf8(kind) ‖ 0x00 ‖ utf8(norm)`, through `blake3` from `@noble/hashes/blake3.js`.
- [ ] **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit.** `feat(guard): extract and hash customer-data candidates`.

### Task 3: own domains and the customer mark

**Files:**
- Create: `packages/gateway/src/guard/own-domains.ts`, `packages/gateway/src/guard/customer-mark.ts`, `packages/gateway/src/config/nimbus-toml/guard.ts`
- Modify: the nimbus.toml section registry, so `[guard]` parses: follow how `[clips]` is registered (`git grep -n "parseClipsToml\|clips-toml" packages/gateway/src/config`)
- Modify: `packages/gateway/src/connectors/_lib/gmail/api.ts`. After `fetchProfile` succeeds in a sync, upsert `guard_own_address(address, 'gmail')`, through a new `recordOwnAddress(db, address, source)` in `own-domains.ts`.
- Test: `own-domains.test.ts`, `customer-mark.test.ts`, `config/nimbus-toml/guard.test.ts`

**Interfaces:**
- Produces:
  - `interface OwnDomains { domains: ReadonlySet<string>; addresses: ReadonlySet<string> }`
  - `PUBLIC_WEBMAIL_DOMAINS` and `isPublicWebmail(domain: string): boolean`
  - `resolveOwnDomains(input: { gitEmail: string | null; recorded: readonly string[]; configured: readonly string[] }): OwnDomains`: an address on a public webmail domain goes to `addresses` only. Every other address adds its domain. Configured entries are domains.
  - `loadOwnDomains(db: Database, configured: readonly string[], gitEmail: string | null): OwnDomains`
  - `recordOwnAddress(db: Database, address: string, source: string): void`
  - `isOwnSender(own: OwnDomains, email: string): boolean`
  - `isCustomerItem(row: { service: string; type: string; authorId?: string | null; metadata?: Record<string, unknown> }, own: OwnDomains, personEmail: (personId: string) => string | null): boolean`
  - `parseGuardToml(raw: unknown): { ownDomains: string[] }`, with the default `[]`

- [ ] **Step 1: Write the failing tests.**
  - `resolveOwnDomains({ gitEmail: "a@acme.io", recorded: ["me@gmail.com"], configured: ["acme.co.uk"] })` gives domains `{acme.io, acme.co.uk}` and addresses `{a@acme.io, me@gmail.com}`. `gmail.com` is not in `domains`.
  - `isOwnSender`:
    - `x@acme.io` is true.
    - `me@gmail.com` is true.
    - `other@gmail.com` is false.
    - `x@ACME.IO` is true.
  - `isCustomerItem`:
    - `{service:"zendesk",type:"ticket"}` is true. So is every service in the customer list.
    - A gmail `email` with `metadata.from: "Jane <jane@cust.com>"` is true. With `from: "Bob <bob@acme.io>"` it is false.
    - An outlook `email` with `authorId: "p1"`, where `personEmail("p1")` is `jane@cust.com`, is true.
    - A slack `message` whose author has no email is false. One whose author is `jane@cust.com` is true.
    - A `github` `pr` is false.
  - `parseGuardToml({ own_domains: ["acme.io"] })` gives `{ ownDomains: ["acme.io"] }`. A non-string entry throws a config error.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** Use `normalizeEmail` from `people/person-store.ts`. The `From` parsing reuses `parseFromHeaderForPerson` (find it with `git grep -n "export function parseFromHeaderForPerson"`).
- [ ] **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit.** `feat(guard): decide which items are customer data`.

### Task 4: fingerprints on every item write and delete

**Files:**
- Create: `packages/gateway/src/guard/guard-context.ts`, `packages/gateway/src/guard/fingerprints.ts`
- Modify: `packages/gateway/src/index/item-store.ts`. Add exactly one call in `upsertIndexedItem` after the write, and one cleanup call in each of `deleteOneItem` (`deleteItemGuardRows`) and `deleteAllItemsForService` (`deleteGuardRowsForItems`, before the item rows are deleted). The file must stay under 500 lines.
- Modify: the boot site from Task 1. After `ensureGuardSalt`, call `setGuardContext(...)`.
- Test: `packages/gateway/src/guard/fingerprints.test.ts`, `packages/gateway/src/index/item-store.guard.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces:
  - `interface GuardContext { salt: Uint8Array; own: OwnDomains }`
  - `setGuardContext(ctx: GuardContext | undefined): void`
  - `getGuardContext(): GuardContext | undefined`
  - `refreshItemFingerprints(db: Database, itemId: string, row: GuardItemInput): void`, where `GuardItemInput = { service; type; title; body?: string|null; bodyPreview?: string|null; authorId?: string|null; metadata?: Record<string, unknown> }`. It deletes the item's `guard_fp` rows, then inserts if `isCustomerItem`:
    - email and phone from all text and string metadata values;
    - names from the name fields;
    - text runs from title + body.

    If the item is NOT marked, it inserts up to `GUARD_COMMON_SAMPLE = 200` text-run hashes into `guard_common` (`INSERT OR IGNORE`). It does nothing when `getGuardContext()` is undefined.
  - `deleteItemGuardRows(db: Database, itemId: string): void` (removes `guard_fp` + `guard_reveal`)
  - `deleteGuardRowsForItems(db: Database, itemIds: readonly string[]): void`. The guard tables have no `service` column, so `deleteAllItemsForService` passes the item ids it already collects (`keys.map(k => k.id)`, as for `deleteGraphEntitiesForItemKeys`) BEFORE its `DELETE FROM item`.

- [ ] **Step 1: Write the failing tests.**
  - `fingerprints.test.ts` (an in-memory DB migrated to 119, context set with a fixed salt and `own = {acme.io}`):
    - A zendesk ticket whose body has `jane@cust.com` and 10 words gets one `email` row and 3 `text` rows.
    - The same ticket refreshed with a body without the email has no `email` row.
    - A github item adds rows to `guard_common` only, and to `guard_fp` none.
    - With the context unset, nothing is written.
  - `item-store.guard.test.ts`:
    - `upsertIndexedItem` of a stripe invoice with `metadata.customer_email` writes `guard_fp` rows.
    - `deleteItemByPrimaryKey` removes them.
    - `deleteAllItemsForService(db, "stripe")` removes them, along with a `guard_reveal` row for that item.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** Writes go through `dbRun`/`dbStmtRun` (I14). Person email lookup uses `getPersonById(db, id)?.canonicalEmail`.
- [ ] **Step 4: Run them and see them pass,** plus `bun test packages/gateway/src/index`.
- [ ] **Step 5: Commit.** `feat(guard): keep fingerprints in step with the index`.

### Task 5: backfill, `guard.status`, `guard.rebuild`, `nimbus guard status|rebuild`, docs

**Files:**
- Create: `packages/gateway/src/guard/guard-rebuild.ts`, `packages/gateway/src/ipc/guard-rpc.ts`, `packages/gateway/src/ipc/server/dispatchers/guard-rpcs.ts`. Wire it like `panic-rpcs.ts`: `phase4-router.ts` plus the `dispatchers.ts` re-export.
- Modify: the boot site. If `guard_meta` has no `built_at`, run `rebuildGuardFingerprints` to completion BEFORE the IPC server starts accepting connections (Review Focus 4).
- Modify: `packages/gateway/src/ipc/lan-rpc.ts`. Add `"guard"` to `FORBIDDEN_OVER_LAN`.
- Create: `packages/cli/src/commands/guard.ts` (the `status` and `rebuild` subcommands), registered in `commands/registry.ts` `COMMAND_NAMES`, `commands/index.ts` and `src/index.ts`.
- Docs: `docs/cli-reference.md` (`### nimbus guard`), `docs/architecture.md` (new section "Customer-data guard"), `docs/roadmap.md` (Wave 5 row 1: progress note, slice 1), `docs/CHANGELOG.md`, `CLAUDE.md`/`GEMINI.md` (schema V119; fix the stale I1–I65 → I1–I66), `.claude/commands/nimbus-file-map.md`.
- Test: `guard-rebuild.test.ts`, `ipc/guard-rpc.test.ts`, `packages/cli/src/commands/guard.test.ts`

**Interfaces:**
- Produces:
  - `rebuildGuardFingerprints(db: Database, ctx: GuardContext, opts?: { batchSize?: number; signal?: AbortSignal; onProgress?: (done: number, total: number) => void }): { items: number; marked: number }`: it clears `guard_fp` and `guard_common`, walks `item` in `batchSize` (default 500) batches, and sets `guard_meta.built_at`.
  - `guardStatus(db): { builtAt: number | null; markedItems: number; fingerprints: Record<GuardKind, number>; ownDomains: string[]; reveals: number }`
  - IPC `guard.status`, gated with `isOwnerReadKind` (deliberate delta from the spec's `isOwnerWriteKind`: it returns counts only, with no customer value, so the owner's editor may show it), and `guard.rebuild` as a `LongRunningJobRegistry` job with `guard.rebuildProgress`/`guard.rebuildDone`/`guard.rebuildError`, gated with `isOwnerWriteKind`.
  - CLI `nimbus guard status [--json]`, `nimbus guard rebuild`.

- [ ] **Step 1: Write the failing tests.**
  - The rebuild over 3 items (1 zendesk, 2 github) gives `{ items: 3, marked: 1 }`, and `built_at` is set.
  - `guard.status` from kind `mcp` is refused with `ERR_GUARD_FORBIDDEN_CLIENT`. From `cli` it returns the counts.
  - `guard.rebuild` from kind `editor` is refused.
  - The CLI `status` text lists marked items, fingerprints per kind and own domains.
- [ ] **Step 2: Run them and see them fail.** **Step 3: Implement.** **Step 4: Run them and see them pass.**
- [ ] **Step 5: Run `bun run preflight:fast`** and the gateway `guard`/`index` suites plus the CLI `guard` suite. Check the committed blobs are formatted.
- [ ] **Step 6: Commit, then open PR 1.**

---

## Slice 2: hiding identifiers from agents (PR 2, I67)

### Task 6: matching and the masker

**Files:**
- Create: `packages/gateway/src/guard/match.ts`, `packages/gateway/src/guard/mask.ts`
- Test: `match.test.ts`, `mask.test.ts`

**Interfaces:**
- Produces:
  - `interface GuardMatch { kind: GuardKind; itemId: string; service: string; start: number; end: number }`
  - `matchText(db: Database, ctx: GuardContext, text: string, opts?: { text?: boolean }): GuardMatch[]`: `text` defaults to `true`. It ignores text runs whose hash is in `guard_common`. It looks hashes up in ONE batched `SELECT … WHERE hash IN (…)`, chunked at 500 parameters. `service` comes from a join to `item`.
  - `maskForAgent(db: Database, ctx: GuardContext, value: unknown, now: number): unknown`: a deep copy where each string has its email/phone/name candidates replaced by stand-ins, skipping any item with an unexpired `guard_reveal`. Identifiers only, never text runs. It collects all strings first and does one batched lookup for the whole value.
  - `STAND_IN_RE = /<customer-(email|phone|name)-\d+>/`

- [ ] **Step 1: Write the failing tests.** Fixture: a zendesk ticket fingerprinted for `jane@cust.com` and the name `Jane Doe` (name field).
  - `maskForAgent(db, ctx, { a: "from Jane@cust.com", b: ["jane@cust.com", "Jane Doe", "bob@acme.io"] }, now)` gives:
    ```
    { a: "from <customer-email-1>", b: ["<customer-email-1>", "<customer-name-1>", "bob@acme.io"] }
    ```
  - With a `guard_reveal` row for the ticket expiring at `now + 1000`, the value comes back unchanged. With it expired at `now - 1`, it is masked.
  - Non-string values (numbers, `null`, booleans) pass through unchanged.
  - Review Focus 1: a value with 2,000 distinct email strings issues 4 or fewer SELECTs (spy on `db.query`) and finishes.
  - `matchText` over a pasted 8-word run from the ticket body gives a `text` match. Over a common phrase also present in `guard_common` it gives nothing.
- [ ] **Step 2: Run them and see them fail.** **Step 3: Implement.** **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit.** `feat(guard): match and mask customer identifiers`.

### Task 7: masking at the IPC and HTTP write boundaries, and invariant I67

**Files:**
- Modify: `packages/gateway/src/ipc/session.ts`. Add `setOutboundTransform(fn: (msg: JsonRpcOutbound) => JsonRpcOutbound): void`. `writeOutbound` (`:78`) applies it before `encodeWithinLimit`, and the session's own error sends that call `this.write` directly today (`:53`, `:69`, `:94`) are routed through `writeOutbound`, so nothing leaves a session without the transform.
- Modify: `packages/gateway/src/ipc/server/server.ts`. Where each session is created, set a transform that returns `msg` when `isOwnerReadKind(clientKinds.get(clientId))`, and otherwise `maskOutbound(db, msg)` with the server's index DB (the kind is read at write time, so an `unknown` connection is masked from its first byte).
- Create: `packages/gateway/src/guard/mask-boundaries.ts`:
  - `maskOutbound(db: Database, msg: JsonRpcOutbound): JsonRpcOutbound` masks `result`, `params`, `error.message` and `error.data`.
  - `maskHttpResponse(db: Database, req: Request, res: Response): Promise<Response>` masks bodies whose content type is `application/json`, any `+json` (SCIM's `application/scim+json`) or `text/*`. It passes through unchanged: status 204 and 304, `HEAD` requests, `/v1/health` and `/v1/openapi.json`. It keeps status and headers, minus `content-length`.

  Both take the DB explicitly (the IPC server passes its index DB; the HTTP server passes the `db` it opens in `startReadOnlyHttpServer`) and read `getGuardContext()` for salt and own domains. If the context is unset, they return the message unchanged: boot sets the context before either server starts (Task 5).
- Modify: `packages/gateway/src/ipc/http-server.ts`. Rename the inner `fetch` body to `fetchUnmasked`, and make `fetch(req) => maskHttpResponse(db, req, await fetchUnmasked(req))` (the path is read from `req` inside the masker).
- Create: `packages/gateway/src/security-invariants/i67-agent-masking.test.ts`
- Docs: `docs/SECURITY-INVARIANTS.md` `## I67` (the spec's I67 text WITHOUT the `guard.allow` clause, which Task 10 adds when `guard.allow` exists; the stated bounds from the spec, and the anti-pattern "masking per method or per tool"), the `CLAUDE.md`/`GEMINI.md` invariant table row and the range I1–I67.
- Test: `mask-boundaries.test.ts`, and a server-level test `ipc/server/guard-masking.test.ts` using the real handshake (`session.declareKind`), as `panic-kind.test.ts` does.

- [ ] **Step 1: Write the failing tests.**
  - `guard-masking.test.ts`:
    - Two concurrent connections, one declared `cli` and one `mcp` (Review Focus 5), call a method whose result contains `jane@cust.com`. `cli` gets it and `mcp` gets `<customer-email-1>`.
    - An undeclared connection gets the masked value.
    - A notification broadcast to both is masked only for `mcp`.
  - `mask-boundaries.test.ts`:
    - A JSON `Response` with the email is masked, and its status (e.g. 201) is preserved.
    - `/v1/health` is untouched.
    - A `image/png` body is untouched.
    - An `application/scim+json` body is masked.
    - A 204 response and a `HEAD` request pass through without error.
    - An IPC error response whose `error.message` contains the email is masked for `mcp`.
    - A session-level error (malformed JSON from an `mcp` client) goes through the transform.
  - `i67-agent-masking.test.ts` (source-pinned):
    - `session.ts` `writeOutbound` applies the transform before encoding.
    - `server.ts` sets the transform for every session it creates, and the kind check goes through `isOwnerReadKind`.
    - `http-server.ts`'s `fetch` returns only through `maskHttpResponse`.
    - Behavioural: the two-connection case.
- [ ] **Step 2: Run them and see them fail.** **Step 3: Implement.** **Step 4: Run them and see them pass,** plus `bun test packages/gateway/src/ipc packages/gateway/src/security-invariants`.
- [ ] **Step 5: Commit.** `feat(guard): hide customer identifiers from every non-owner connection (I67)`.

### Task 8: `guard.reveal`, a human-only typed HITL action

**Files:**
- Modify: `packages/gateway/src/engine/executor.ts`:
  - add `"guard.reveal"` (only; `guard.allow` comes in Task 10) to `HITL_REQUIRED_BACKING` (`:100`), with a comment naming `guard/guard-actions.ts`;
  - extend `isOwnerOnlyActionType` (`:412`) with `|| type.startsWith("guard.")`;
  - in `renderConfirmPhase` (`:1335`), one call to `guardConfirmPlan(action.type)` from `guard/guard-actions.ts` before the `NO_CONFIRM` fallback.
- Create: `packages/gateway/src/guard/guard-actions.ts`:
  - `GUARD_CONFIRM_TEXT = { "guard.reveal": "reveal to agents" } as const` (Task 10 adds `"guard.allow": "allow this commit"`)
  - `guardConfirmPlan(type: string): { kind: "text"; text: string } | undefined`
  - `runGuardApproval(ctx: ServerCtx, clientId: string, action: { type: GuardActionType; payload: Record<string, unknown> }): Promise<boolean>`, where `GuardActionType = keyof typeof GUARD_CONFIRM_TEXT`, builds a `ToolExecutor` exactly like the `egress.prune` approval in `ipc/server/dispatchers/share-rpcs.ts:~185-197`. Its consent channel is `bindConsentChannel(humanOnlyConsent(ctx.consentImpl, () => {}), clientId)` (`humanOnlyConsent` wraps a `ConsentCoordinator`; `bindConsentChannel` turns one into a `ConsentChannel`), and it returns `gate === "proceed"`.
- Modify: `packages/gateway/src/ipc/guard-rpc.ts`. Add `guard.reveal` `{ itemId: string; forMs?: number }`:
  - `forMs` defaults to 3,600,000 and is capped at 86,400,000;
  - `ERR_GUARD_UNKNOWN_ITEM` if the item does not exist;
  - on approval, upsert `guard_reveal` and audit `guard.reveal`.

  Add `guard.revealList` and `guard.revealRevoke { itemId }`, which need no approval. All are gated with `isOwnerWriteKind`.
- Modify: `SECRET_IPC_METHODS` in all parity places (`gateway ipc/proof/secret-ipc-methods.ts`, `cli lib/ipc-proof/secret-ipc-methods.ts`, `ui/src-tauri/src/ipc_proof.rs`, the counts in `scripts/ci/ipc-proof-parity.test.ts` and `ipc_proof_tests.rs`). Add `guard.reveal`; the count goes 13 → 14.
- Modify: `packages/cli/src/commands/guard.ts`. Add `reveal <item-id> [--for <duration>]`, `reveal --list`, `reveal --revoke <item-id>`. It uses `requireProcessOwnerTerminal` + `registerConsentPromptHandler` as in `commands/extension/approve.ts:~100-111`, and `declareCliClientKind`.
- Test: `guard-actions.test.ts`, `ipc/guard-reveal.test.ts`, CLI `guard.test.ts` additions, `security-invariants/i67-reveal-human-only.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - `guard.reveal`:
    - Answered `{approved:true, typed:"reveal to agents", answerSource:"human"}` writes `guard_reveal` with `expires_at = now + forMs` and audits it.
    - Answered with `answerSource:"auto"` writes nothing.
    - Answered `typed:"reveal"` writes nothing.
  - `isOwnerOnlyActionType("guard.reveal")` is true, so no delegate can answer it.
  - The agent door refuses a proposal of type `guard.reveal` with `ERR_CAPTURE_ACTION_NOT_PROPOSABLE`. Drive it through `connectors/connector-writes/agent-door-runtime.ts`. This replaces the spec's nonexistent `ACTION_PROPOSABILITY`.
  - `guard.reveal` from kind `mcp` is refused.
  - The CLI with no TTY prints the existing no-terminal decline and exits non-zero.
- [ ] **Step 2: Run them and see them fail.** **Step 3: Implement.** **Step 4: Run them and see them pass,** plus `bun test packages/gateway/src/engine packages/gateway/src/ipc scripts/ci/ipc-proof-parity.test.ts`, and `cargo test` in `packages/ui/src-tauri` for `ipc_proof_tests`.
- [ ] **Step 5: Commit.** `feat(guard): reveal one record to agents with the owner's typed approval`.

### Task 9: stand-ins coming back, and the agent-kit denials

**Files:**
- Create: `packages/gateway/src/guard/stand-ins.ts`: `containsStandIn(value: unknown): boolean` (a deep walk over strings, using `STAND_IN_RE`) and `STAND_IN_REFUSAL = "contains a hidden customer value; the owner must reveal the record first"`.
- Modify: `packages/gateway/src/connectors/connector-writes/model-write-refusals.ts` `modelWriteRefusal` (`:812`). Return `STAND_IN_REFUSAL` when `containsStandIn(input)`.
- Modify: `packages/gateway/src/engine/executor.ts`. Add the first branch of `runGateChecks` (`:~1656`, reached by both `gate()` and `execute()`'s `gateWithin()`): `if (isOutsideOrigin(action) && containsStandIn(action.payload)) return refuseGate(record, STAND_IN_REFUSAL);`, so the refusal is audited and egress-recorded like the other gate refusals. This covers agent-door writes and `mcp_*`.
- Modify: `packages/cli/src/agent-kits/steer-table.ts`. Add `["nimbus","guard","allow"]`, `["nimbus","guard","reveal"]`, `["nimbus","search"]`, `["nimbus","ask"]`, `["nimbus","query"]` and `["nimbus","item"]` to `OWNER_COMMANDS`. `STEER_TABLE_VERSION` goes 1 → 2. Update the `OWNER_COMMAND_REASON` copy and `scripts/agent-kits/steer-table.test.ts`.
- Docs for slice 2: cli-reference (`guard reveal`, and the hidden-values note on `nimbus mcp`), architecture, `SECURITY-INVARIANTS` I67 (already), the agent-kit docs page, roadmap (Wave 5 row 1 progress), CHANGELOG, file map.
- Test: `stand-ins.test.ts`, executor test `engine/executor.stand-in.test.ts`, the model-write-refusals case, the steer-table test.

- [ ] **Step 1: Write the failing tests.**
  - `containsStandIn({ body: "hi <customer-email-2>" })` is true. `"<customer-x-1>"` is false.
  - An agent-origin action `{ type: "zendesk.ticket.reply", payload: { body: "to <customer-email-1>" }, origin: <agent> }` is rejected with `STAND_IN_REFUSAL` through BOTH `gate()` and `execute()`; the dispatcher is never called, and the audit row records the refusal.
  - An owner `cli`-origin action with the same payload is not refused by this check.
  - `modelWriteRefusal("zendesk_ticket_reply", { body: "<customer-name-1>" }, ctx)` returns `STAND_IN_REFUSAL`.
- [ ] **Step 2: Run them and see them fail.** **Step 3: Implement.** **Step 4: Run them and see them pass.**
- [ ] **Step 5: Run `bun run preflight:fast`** and the touched suites, and check the committed blobs. Commit and open PR 2.

---

## Slice 3: the commit hook (PR 3)

### Task 10: `guard.checkStaged` and `guard.allowCommit`

**Files:**
- Modify: `packages/gateway/src/ipc/guard-rpc.ts`:
  - `guard.checkStaged { repoKey: string; added: { file: string; line: number; text: string }[] }` returns `{ allowed: boolean; matches: { file: string; line: number; kind: GuardKind; service: string; itemId: string }[] }`.
    - If an unexpired `guard_allow` row exists for `repoKey`, it deletes the row (one commit), audits `guard.allow.used`, and returns `allowed: true` with the matches it found.
    - Otherwise `allowed` is `matches.length === 0`.
  - `guard.allowCommit { repoKey: string; repoPath: string; matchCount: number }` runs `runGuardApproval` with `guard.allow`. On approval it upserts `guard_allow(repoKey, now + 600000)` and audits `guard.allow`. Returns `{ approved: boolean }`.

  Both are gated with `isOwnerWriteKind`.
- Modify: `executor.ts` `HITL_REQUIRED_BACKING`: add `"guard.allow"`; `guard/guard-actions.ts` `GUARD_CONFIRM_TEXT`: add `"guard.allow": "allow this commit"` (the `guard.` prefix in `isOwnerOnlyActionType` from Task 8 already covers it).
- Modify: `SECRET_IPC_METHODS` parity places. Add `guard.checkStaged` and `guard.allowCommit`; the count goes 14 → 16.
- Docs: `SECURITY-INVARIANTS` I67 gains the sentence "`guard.allow` takes effect only on the owner's human typed approval".
- Test: `ipc/guard-check-staged.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - An added line containing `jane@cust.com` gives `allowed: false` and one email match with the right file and line. The response never contains `jane@cust.com`: assert on `JSON.stringify`.
  - After an approved `guard.allowCommit`, the next `checkStaged` gives `allowed: true`, and the one after that gives `allowed: false` again.
  - An allow that expired 1 ms ago does not count.
  - `guard.allowCommit` answered `auto` returns `{ approved: false }` and writes no row.
- [ ] **Step 2: Run them and see them fail.** **Step 3: Implement.** **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit.** `feat(guard): check staged additions and allow one commit with the owner's approval`.

### Task 11: `nimbus guard install|uninstall|check-staged|allow|show`, and the hook

**Files:**
- Create: `packages/cli/src/commands/guard-hook.ts` (install, uninstall, the hook script text) and `packages/cli/src/commands/guard-staged.ts` (check-staged, allow, show). `guard.ts` dispatches to them.
- Hook script, exact (POSIX `sh`, LF line endings, mode `0o755`):
  ```sh
  #!/bin/sh
  # nimbus-guard pre-commit hook (nimbus guard uninstall removes it)
  nimbus guard check-staged || exit 1
  if [ -x "$(dirname "$0")/pre-commit.nimbus-chained" ]; then
    exec "$(dirname "$0")/pre-commit.nimbus-chained" "$@"
  fi
  ```
- Behaviour:
  - **`install [--repo <path>]`:**
    - Resolves the hooks dir with `git -C <repo> rev-parse --git-path hooks`.
    - If `git config core.hooksPath` is set and resolves outside the repo's git dir, it refuses with exit 1 and prints `add this line to <dir>/pre-commit: nimbus guard check-staged || exit 1`.
    - It renames an existing `pre-commit` to `pre-commit.nimbus-chained`. If ours is already installed, it is a no-op.
  - **`uninstall`:** restores the chained hook.
  - **`check-staged`:**
    - Reads `git diff --cached -U0 --no-color --no-ext-diff`, takes `+` lines (not `+++`), and skips binary files.
    - `repoKey` is the hex BLAKE3 of the absolute `git rev-parse --absolute-git-dir`, computed in the CLI.
    - It prints each match as `<file>:<line> <kind> from <service> record <itemId>`, then `Blocked: staged changes contain customer data. To commit anyway, run in your own terminal: nimbus guard allow`.
    - Exit 1 on a block.
    - If the gateway is not running: exit 1 and print `Nimbus gateway is not running; start it with nimbus start, or skip this check with git commit --no-verify`.
  - **`allow`:** `requireProcessOwnerTerminal` + `registerConsentPromptHandler`, then `guard.allowCommit`.
  - **`show <item-id>`:** an owner read of the item's service and title. The masking boundary does not mask the owner's `cli`.
- Docs for slice 3: cli-reference, architecture, roadmap (Wave 5 row 1 ✅ with the reshaping), CHANGELOG, agent-kit docs, file map.
- Test: `packages/cli/src/commands/guard-hook.test.ts` (a temp git repo via `git init` in `mkdtempSync(join(tmpdir(), …))`) and `guard-staged.test.ts` (DI'd gateway client)

- [ ] **Step 1: Write the failing tests.**
  - `install` in a fresh repo writes the hook with the exact text. The mode is executable (skip the mode check on Windows).
  - `install` over an existing hook renames it, and `uninstall` restores the original bytes.
  - A repo with `core.hooksPath=.husky` gives exit 1 and the one-line instruction.
  - `check-staged`:
    - A staged added line with the fixture email gives exit 1 and the exact output lines.
    - Review Focus 3: a staged change that only DELETES that line gives exit 0.
    - A binary file is skipped.
    - The gateway unreachable gives exit 1 and the exact gateway-down line.
  - The hook end to end (Linux and macOS; on Windows through Git for Windows `sh` when `Bun.which("sh")` is found): a commit with the fixture email fails and a clean commit succeeds. Use the DI seam to point `nimbus` at a fake that prints and exits; no real gateway.
- [ ] **Step 2: Run them and see them fail.** **Step 3: Implement.** **Step 4: Run them and see them pass.**
- [ ] **Step 5: Run `bun run preflight:fast`** and the suites, and check the blobs. Commit and open PR 3.

---

## Slice 4: escalating mail sends (PR 4)

### Task 12: mail escalation in the executor

**Files:**
- Create: `packages/gateway/src/guard/mail-escalation.ts`:
  - `mailEscalationTypes(rows: readonly ConnectorWriteRow[]): ReadonlySet<string>`: every row whose `actionType` ends in `.mail.send`, `.message.send` or `.draft.create`, plus `email.send` and `email.draft.create`. Exclude `gmail.draft.send` (it carries only a draft id; a stated bound).
  - `guardMailMatches(db, ctx, action: PlannedAction): GuardMatch[]`: reads `extractToolInput(action)` (`engine/tool-input.ts`; connector writes nest their arguments under `payload.input`), falling back to `action.payload` for the generic `email.*` types, and runs `matchText` over the joined string values of `subject`, `body`, `html`, `text`, `to`, `cc` and `bcc`, if present.
  - `type GuardMailCheck = (action: PlannedAction) => { matches: GuardMatch[]; promptBlock: string }` and `createGuardMailCheck(db: Database): GuardMailCheck`. It closes over `db`, reads `getGuardContext()`, and builds `promptBlock` with `guardMailPromptBlock(db, matches)`. It returns `{ matches: [], promptBlock: "" }` when the context is unset.
  - `guardMailPromptBlock(db, matches): string`: `Customer data:` and one line per distinct item, `- <service> <title>`. The owner sees titles, never the matched values.
- Modify: `packages/gateway/src/engine/executor.ts`. `ToolExecutor` holds no `Database`, so add `guardMailCheck?: GuardMailCheck` to `ToolExecutorExtras` (`:864`), wired in production where the executor is built with the index DB (`createGuardMailCheck(db)`); absent means no escalation. Then, one call each:
  - Before `renderConfirmPhase` in `resolveHitlApproval`, when `action.type` is in `mailEscalationTypes(this.rows())`, compute `scope.guardMail = this.extras.guardMailCheck?.(action)` (`{ matches, promptBlock }`) (a new optional field on `GateScope`, `:729`; never on `PlannedAction`). Thread `scope` into `renderConfirmPhase`, `approvalPhase` and `tryDelegatedApproval` (they do not take it today).
  - In `renderConfirmPhase`, if `scope.guardMail.matches` is non-empty, return `{ kind: "text", text: "send customer data" }`. A wave-4 row's own confirm text wins; append ours to its prompt.
  - In `tryDelegatedApproval` (`:1060`), return `"fallback"` when `scope.guardMail.matches` is non-empty, beside the `boundRowOf` check.
  - At the `standingRuleStep` call (`:1375`), skip standing rules when `scope.guardMail.matches` is non-empty.
  - Append `scope.guardMail.promptBlock` to the consent prompt (`engine/executor/consent-display.ts` takes it as a string; it needs no DB).
  - Set the audit field `guard_matches` to the count on `GateRecord`.
- Docs: cli-reference (the approval note on mail sends), architecture, SECURITY-INVARIANTS (I2 note: escalation), roadmap (Wave 5 row 2 ✅ with its bounds), CHANGELOG, file map.
- Test: `guard/mail-escalation.test.ts`, `engine/executor.guard-mail.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - `mailEscalationTypes(CONNECTOR_WRITE_ROWS)` (export of `connectors/connector-writes/index.ts`) equals exactly `{gmail.message.send, outlook.mail.send, fastmail.mail.send, imap.mail.send, protonmail.mail.send, apple.mail.send, gmail.draft.create, apple.mail.draft.create, outlook.draft.create, email.send, email.draft.create}`, computed from the real row table. The test fails if a new mail row appears unaccounted for.
  - A `gmail.message.send` whose body has the fixture email:
    - The prompt contains `Customer data:` and `- zendesk <ticket title>`, and not the email itself.
    - A typed `send customer data` with `answerSource:"human"` proceeds.
    - A plain approval without the typed text is rejected.
    - The audit row has `guard_matches: 1`.
    - With a delegation configured, it falls back to the owner.
    - With a matching standing rule, it still prompts.
  - The same send without customer data is approved exactly as before: no typed confirmation, and the prompt is unchanged.
- [ ] **Step 2: Run them and see them fail.** **Step 3: Implement.** **Step 4: Run them and see them pass,** plus `bun test packages/gateway/src/engine packages/gateway/src/security-invariants`.
- [ ] **Step 5: Run `bun run preflight:fast`,** check the blobs, commit and open PR 4.

---

## Slice 1 outcome (PR #2477) — carry forward into slices 2-4

These decisions were made while slice 1 was built. Later slices must honour them.

- **Text runs are winnowed** (owner, 2026-12-21): window `GUARD_WINNOW_WINDOW = 4` (`guard/winnow.ts`). The slice 3 matcher hashes EVERY 8-word run of its input and looks each one up; it never winnows its input. The guarantee is that any copied passage of 11 words or more matches.
- **Phones** are stored both in full and as their last 10 digits. The matcher uses the same extractor.
- **`GUARD_ALGO_VERSION`** (`guard/guard-hash.ts`) must be bumped whenever extract, hash or winnow change. Boot then rebuilds from scratch.
- **"Out of date" means fail-closed:** `guard_meta` has `stale`, `rebuild_in_progress` or `rebuild_cursor`, or no `built_at`, or the salt or algorithm version mismatches. Slice 3: the commit check BLOCKS with "guard rebuilding". Slice 2: decide how masking behaves while out of date. Mask anything from the customer services whole, or refuse.
- **Boot waits for the rebuild for at most 20 s**, then finishes it in the background. This departs from Review Focus 4: a rebuild that runs to completion before the gateway listens cannot finish on a large index before `nimbus start`'s 60 s ready-wait kills it.
- **`guard.status` counts are as of the last completed rebuild**, from `guard_meta` (`count_*`).

### Rulings recorded in the slice 1 ledger

- Ruling: recordOwnAddress, when it inserts a NEW address, reloads own domains into the guard context (setGuardContext with loadOwnDomains) — items fingerprinted before stay as they were until `nimbus guard rebuild` (guard status says when it was built) — cost if wrong: a customer email from the owner's own new address stays marked until rebuild (over-marking, safe direction).
- Ruling: boot backfill blocks until done, once (guard_meta.built_at) — spec Review Focus 4 — cost: a slow first start after upgrade on a large index; log progress every batch.
- Ruling: git email at boot via agents/_lib/self-person.ts defaultRunGitConfigUserEmail (trimmed); null is fine.
- Ruling: a changed fingerprint salt must invalidate guard_fp — Task 5 records `salt_id` (hex blake3 of the salt, first 16 bytes) in guard_meta and the boot backfill rebuilds when it differs from the live salt — reviewer risk on Task 1 (unreadable macOS item regenerates the salt silently) — cost if wrong: stale fingerprints that never match until a manual rebuild.
- Task 3: implementer af023ee5f73b474a0 (BASE 6ff14b103). Ruling: recordOwnAddress returns boolean (new row) instead of void — Task 4 uses it to refresh the guard context (pre-flight ruling) — cost if wrong: one signature change
- Ruling: whole-domain "own" only from the git email (non-webmail) and configured domains; mailbox-profile addresses are address-only — a webmail list can never be complete, and a false "own domain" is a leak — cost if wrong: a Workspace owner's colleagues are marked customer until they configure [guard] own_domains (over-marking, safe).
- Ruling: email with no determinable sender = customer (fail closed); chat with unknown author = not customer — chat bots/teammates without email would over-mark nearly all chat — cost if wrong: a customer chat author with no email on file is not marked (stated bound; spec says chat marked by author email).
- Task 4: implementer afa5e739088f2a9d1 (BASE 6f1a9c074). Ruling: a fingerprint failure never fails indexing — warn + guard_meta('stale','1'), boot/rebuild repairs — indexing is load-bearing for the whole product — cost if wrong: an item indexed without fingerprints until the next rebuild (status shows stale).
- Ruling: person merge (people/linker.ts:424) does not refresh fingerprints — stated bound until rebuild, same as own-address reload — cost: a re-attributed item keeps its old mark until `nimbus guard rebuild`.
- Ruling: guard_common growth is bounded by Task 5's rebuild (clear + resample) — cost if wrong: table grows ~200 rows per distinct unmarked item between rebuilds.
- Ruling: boot rebuild is batched, per-batch committed, resumable (rebuild_cursor), with a 20 s pre-listen budget; the remainder runs after listen in the background with stale=1 — spec Review Focus 4 asked for complete-before-listen, but that cannot be met for large indexes without being killed by the 60 s ready wait — cost if wrong: for the first minutes after upgrade the guard is incomplete; slice 2/3 MUST treat stale (or rebuild_cursor present) as fail-closed (carry into slice 2/3 dispatch: commit check blocks with "guard rebuilding"; agent masking decision needed in slice 2).
- Ruling: CLI text keeps ASCII hyphen (Windows consoles) — cosmetic.
- OWNER DECISION 2026-12-21: winnow text-run fingerprints, 1 in 4 (window 4) — guaranteed catch >= 11 words.
