# Customer-data guard: design (Phase 12 Wave 5, rows 1 and 2)

2026-12-21. Covers the roadmap rows "Taint-barrier data provenance" and "Provenance-aware HITL escalation" (`docs/roadmap.md` § Phase 12 Wave 5), reshaped by the owner's answers below.

## Intent

The owner's words: the leak to stop is **"an agent copying customer data into a test file or an email."** A coding agent (Claude Code, Codex, any MCP client) reads customer records through Nimbus's MCP server and pastes them somewhere they should not go.

Two places the leak can happen, and what Nimbus can reach:

- **A committed file.** Nimbus never sees a commit, so a git pre-commit hook asks the gateway to check the staged additions against fingerprints of customer data.
- **An email.** Agents cannot send mail through Nimbus at all (`gmail_message_send`, `gmail_draft_send`, `outlook_mail_send` are in `MODEL_NEVER_OFFERED_TOOL_IDS`, `connectors/connector-writes/model-offerable.ts`), so an agent's email leak happens through the agent's own tools, out of Nimbus's sight. The only control Nimbus has is at the hand-over: **outside agents are never given customer identifiers** (owner chose this, option 2, 2026-12-21). The owner's own sends through Nimbus are also checked.

## Owner decisions (2026-12-21)

1. **What counts as customer data:** support and CRM records whole — Zendesk, Intercom, Salesforce, HubSpot, Pipedrive, Stripe; email and chat (Gmail, Outlook, Slack, Teams, Discord) only when they come from outside the owner's own domain(s).
2. **Matching:** both identifiers (email addresses, phone numbers, full names) and copied text (runs of about 8 words).
3. **Gateway not running at commit time:** block the commit.
4. **Agents:** customer identifiers are replaced with stand-ins in everything the gateway gives an agent (option 2).
5. **Overrides and reveals need the owner's approval in a separate prompt** (2026-12-21, after the builder check): `nimbus guard allow` and `nimbus guard reveal` only *request*; nothing happens until the owner approves it through the executor's HITL gate. *As built (corrected after the Antigravity review):* the consent prompt goes to the terminal that ran the command, under `humanOnlyConsent` (`ipc/consent.ts`) with a typed confirmation, so only an answer a person typed at a real terminal approves; the CLI declines by itself when it has no owner terminal (`lib/interactive-ipc-handlers.ts`), which is how an agent's shell runs it. Not the desktop app and not `nimbus approvals` (that queue is MCP captures only).

## Goals

- G1. Mark customer data at index time, per decision 1, and keep a fingerprint set for it (identifiers + text runs), stored only as salted hashes.
- G2. `nimbus guard install` adds a pre-commit hook to one repo; the hook blocks a commit whose added lines match, names each match without printing it, and fails closed when the gateway is down.
- G3. `nimbus guard allow` requests an override of the next commit in that repo; the owner approves it (HITL); it is consumed by one commit and audit-logged.
- G4. Every result the gateway returns to a connection whose kind is **not** `cli`, `ui` or `editor` (so `mcp`, `unknown`/undeclared and every other kind), and every HTTP API JSON or text response except health and the OpenAPI document (every bearer scope — `data`, `agents`, `briefs`, `resolve`, `egress`, `prereview`, `incidents`, the owner's web clipper included — SCIM, write responses and unauthenticated GETs), has customer identifiers replaced with stand-ins (`<customer-email-1>`, `<customer-phone-1>`, `<customer-name-1>`, numbered per response).
- G5. The owner can reveal one record to agents for a limited time (`nimbus guard reveal <item>` requests it; the owner approves it, HITL), audit-logged.
- G6. A mail send through Nimbus (every `*.mail.send` / `*.message.send` row: Gmail, Outlook, Fastmail, IMAP, Proton, Apple Mail; and draft create rows) whose text matches a record that does not hold every recipient's address escalates (owner decision 2026-12-22, replacing "body, subject or recipients match"; see § 6): the prompt names the matched records, needs a typed confirmation, and can never be answered by a standing rule or a delegate.

## Non-goals

- A browser or clipboard DLP; anything for email the agent sends with its own tools beyond G4.
- Unmasking for an agent without the owner (no agent-requested reveal).
- Masking on the owner's own surfaces (`cli`, `ui`, `editor`) — the owner sees their own data.
- ChatOps replies, LAN/federated answers, shares: unchanged here (their own gates, I17/I23/I27); stated as bounds.
- Detecting paraphrased or summarized customer data.

## Anti-goals (a failure even if it works)

- A fingerprint store that can be read back as customer data.
- A hook that agents routinely trip on non-customer text (false positives teach people to `--no-verify`).
- A guard the agent can switch off: masking is decided by the gateway, never by a request field; overrides and reveals take the owner's HITL approval, never a CLI command alone.

## Constraints

- Non-negotiables in `CLAUDE.md` (local-first, HITL in the executor, no plaintext secrets, platform equality, no `any`).
- New invariant **I67** (highest live is I66): the triple rule — wiring + `docs/SECURITY-INVARIANTS.md` + enforcement test in one commit.
- Schema **V119** (current 118); migrations are step functions (`index/migrations/`), not per-version files.
- Files under 500 lines; baselined files never grow (`item-store.ts`, `executor.ts`, `local-index.ts` are large — new logic in new modules, one call each).
- Cross-platform hook: must run under Git for Windows' sh, macOS and Linux.

## Design

### 1. Marking (`guard/customer-mark.ts`)

A pure function `isCustomerItem(row, own: OwnDomains, personEmail: (personId) => string | null): boolean` decides per item at write time:

- service in {zendesk, intercom, salesforce, hubspot, pipedrive, stripe} → true.
- gmail/outlook `email`: the sender address (gmail `metadata.from`; outlook via `author_id` → person's canonical email) is outside `own` → true.
- slack/teams/discord `message`: author's person has a linked email outside `own` → true; no linked email → false (stated bound).
- anything else → false.

**Own domains** (`OwnDomains`): the domain of `git config user.email` and of each connected Gmail profile address (`fetchProfile`, persisted on the next sync), plus `[guard] own_domains = [...]` in `nimbus.toml`. Public webmail domains (a fixed list: gmail.com, googlemail.com, outlook.com, hotmail.com, live.com, yahoo.com, icloud.com, me.com, proton.me, protonmail.com, aol.com, gmx.*, fastmail.com) never count as own; for them only the exact owner addresses count. Builder's call: where the Gmail profile address is persisted.

### 2. Fingerprints (`guard/fingerprints.ts`, schema V119)

Tables (V119):

- `guard_fp(hash BLOB, kind TEXT CHECK(kind IN ('email','phone','name','text')), item_id TEXT, PRIMARY KEY(hash, kind, item_id))`, index on `item_id`.
- `guard_common(hash BLOB PRIMARY KEY)` — text-run hashes also seen in unmarked items (suppressed when matching).
- `guard_reveal(item_id TEXT PRIMARY KEY, expires_at INTEGER, revealed_by TEXT)`.
- `guard_allow(repo_key TEXT PRIMARY KEY, expires_at INTEGER)` (one-shot commit override; `repo_key` = hash of the repo's absolute git dir).

Hashing: `blake3(salt || normalized)` with a 32-byte salt in the Vault under `guard.fingerprint.salt` (`ensure…` pattern of `chatops/channel-salt.ts`, fail-closed at boot). Added to `nimbus panic`'s rotation? **No** — rotating it invalidates every fingerprint; panic leaves it (stated).

Extraction from a marked item's title, body, `bodyPreview` and string metadata values:

- **email:** RFC-ish regex, lower-cased.
- **phone:** sequences of 9–15 digits after stripping spaces, dots, dashes, parentheses and a leading `+`.
- **name:** two or three consecutive capitalized words taken only from known name fields (`metadata.customer_name`, `source_author_name`, `person_name`, gmail/outlook display name) — not from free text (too many false positives); normalized lower-case single-spaced.
- **text:** every run of 8 consecutive words (lower-cased, punctuation stripped, whitespace collapsed) from title + body; bodies capped at the full-body store's limit.

Common-phrase suppression: text runs from unmarked items are hashed into `guard_common` (bounded: at most N per item, builder's call); a text-run match is ignored if its hash is in `guard_common`.

Wiring: one call inside `upsertIndexedItem` (`index/item-store.ts`, the SQL chokepoint every writer reaches — sync, clips, briefs, glossary, `upsertNimbusItemIntoItemTable`) to `refreshItemFingerprints(db, itemId, row)` — delete the item's rows, re-insert if marked. Delete side: `deleteOneItem` removes the item's `guard_fp` and `guard_reveal` rows and `deleteAllItemsForService` removes the service's. A backfill step (`nimbus guard rebuild`, also run once after V119 by a long-running job) covers existing items. Own-domain changes require a rebuild (the command says so).

### 3. Matching (`guard/match.ts`)

`matchText(db, salt, text): GuardMatch[]` where `GuardMatch = { kind, itemId, line?: number, file?: string }`. Extracts candidates from the input the same way (emails, phones, two/three-capitalized-word names, 8-word runs), hashes, looks up. Never returns the matched value.

### 4. The commit hook (CLI `nimbus guard`)

- `nimbus guard install [--repo <path>]`: writes `.git/hooks/pre-commit` (resolving `git rev-parse --git-path hooks`, so worktrees and `core.hooksPath` repos work). If a pre-commit hook exists, it is renamed `pre-commit.nimbus-chained` and the Nimbus hook runs it after its own check, propagating its exit code. `nimbus guard uninstall` restores it. A repo using `core.hooksPath` pointing outside `.git` (husky): install refuses and prints the one line to add to that hooks dir. The hook script is a POSIX `sh` script calling `nimbus guard check-staged`.
- `nimbus guard check-staged`: reads `git diff --cached -U0 --no-color`, sends added lines (file + line number) to the gateway over IPC `guard.checkStaged`; prints each match as `<file>:<line> <kind> from <service> record <item id>` — **no title and never the matched value** (the agent that ran `git commit` reads this output, and titles often hold the customer's name; my call after the builder check). `nimbus guard show <item id>` on the owner's terminal shows the title. Exit 1 on any match. Binary files skipped. Gateway not reachable → exit 1 with `Nimbus gateway is not running; start it (nimbus start) or skip this check once with nimbus guard allow` — and `guard allow` itself needs no gateway? **It needs the gateway** (audit). Stated bound: with the gateway down the only bypass is `--no-verify`.
- `nimbus guard allow [--repo <path>]`: IPC `guard.allowCommit` runs a HITL action `guard.allow` through the executor naming the repo and the current match count: a new type in `HITL_REQUIRED_BACKING` (I2), in `isOwnerOnlyActionType` (I20: never delegable), `ACTION_PROPOSABILITY` `denied("gateway_internal")` (no door proposes it), never standing-rule eligible (I55), consent through `humanOnlyConsent` with typed confirmation `allow this commit`. Only on approval does the gateway write `guard_allow` with a 10-minute expiry and audit it; the next `check-staged` in that repo consumes it (one commit). The command waits for the decision; there is no `--no-wait`.
- IPC methods `guard.checkStaged`, `guard.allowCommit`, `guard.reveal`, `guard.status`, `guard.rebuild`: gated with `isOwnerWriteKind` from `ipc/_lib/owner-kinds.ts` (never an inline `cli`/`ui` check — I63's drift test), denied over LAN (`FORBIDDEN_OVER_LAN`), not on the Tauri allowlist. `guard.checkStaged`, `guard.allowCommit` and `guard.reveal` join `SECRET_IPC_METHODS` (I62, all parity lists): a staged diff may hold customer data and a squatted pipe could answer "clean". Builder's call on the exact payload shapes.

### 5. Masking for agents (`guard/mask.ts`, invariant I67)

In `ipc/server/server.ts`, around both `session.writeOutbound` (responses) and `session.writeNotification` (notifications, `broadcastNotification`/`notifyClient`, agent stream chunks, brief notifications) for every connection where `!isOwnerReadKind(kind)` — so `mcp`, `unknown`/undeclared and any future kind; and in the HTTP server at the single top-level `Bun.serve` `fetch` return, for every JSON or text response except health and the OpenAPI document (bearer GETs, `POST /v1/clips/related`, `/v1/prereview`, `/v1/incidents`, `/scim/*`, write responses, unauthenticated GETs such as `/v1/preflight/deploy`): every string in the JSON result is scanned with the same candidate extraction (emails, phones, names from two/three capitalized words) and any candidate whose hash is in `guard_fp` with kind email/phone/name — and whose item is not in an unexpired `guard_reveal` row — is replaced with `<customer-email-N>` / `<customer-phone-N>` / `<customer-name-N>` (same value → same N within one response). Text runs are not masked (the agent still reads the ticket).

- Placement: at the two write boundaries, not per method or per dispatcher, so a new method, notification or stream cannot be served unmasked. The kind is the connection's handshake kind (`client-kind.ts`), read through `owner-kinds.ts`, never a request field.
- **I67:** "A result, notification or stream sent to a connection that is not `cli`/`ui`/`editor`, or an HTTP API JSON or text response other than health and the OpenAPI document, passes through `maskForAgent()`; customer identifiers leave only for an item the owner revealed through an approved `guard.reveal`; `guard.allow` and `guard.reveal` take effect only on the owner's HITL approval."
- Reveal: `nimbus guard reveal <item-id> [--for 1h]` (IPC `guard.reveal`) runs a HITL action `guard.reveal` (same wiring as `guard.allow`, typed confirmation `reveal to agents`); on approval the gateway writes `guard_reveal` (max 24 h) and audits it. `--list` and `--revoke` need no approval (revoking only narrows).
- **Stand-ins coming back:** any action whose origin is outside (`isOutsideOrigin`, so agent-door writes, I58, user-MCP `mcp_*` calls, I42) and any model-door write (I53, `modelWriteRefusal`) whose payload contains a stand-in (`<customer-(email|phone|name)-N>`) is refused with `contains a hidden customer value; the owner must reveal the record first` (my call: stand-ins are numbered per response, so they cannot be mapped back, and must never be sent literally).
- **Kit deny rules:** the Claude Code and Codex kits (`packages/cli/src/agent-kits/steer-table.ts`, bump `STEER_TABLE_VERSION`) add `nimbus guard allow`, `nimbus guard reveal`, `nimbus search`, `nimbus ask`, `nimbus query` and `nimbus item` to their owner-command denials — accident reduction only.

### 6. Email escalation (executor)

For every mail-send and draft-create action type — matched by name (`*.mail.send`, `*.message.send`, `*.draft.create`, `email.send`), with a test that holds every mail row of `connectors/connector-writes/` to it (today the seven sends, `gmail.draft.create`, `apple.mail.draft.create`, `outlook.draft.create`) plus the generic `email.send` and `email.draft.create` in `HITL_REQUIRED_BACKING` (there is no `gmail.draft.update`): before the approval phase, run `matchText` over every string of the tool input. A record belongs to a recipient whose address it holds; a match counts only when some recipient (`to`, `cc`, `bcc`) is not in its record. An address or name on the address line is never a match itself. When any recipient entry is not exactly one whole address, or there is none, no record is theirs. HTML is read as a mail client shows it: entities decoded, comments and tags removed. The restriction is applied in `approvalPhase`, the only caller of the standing-rule step and the delegate. No guard context means the gateway did not boot (a salt failure stops it), so that case is not escalated. Residuals: a record that holds two customers' addresses may go to either; a wrong customer who is sent no known data gets the ordinary approval. `gmail.draft.send` carries only a draft id, so it is not re-checked (stated bound; the draft was checked when created or updated through Nimbus). On any match:

- the consent prompt adds a `Customer data:` block naming each matched record (service + title, never the value);
- a typed confirmation is required (`confirm.kind = "text"`, phrase `send customer data`), even though the row has no `withConfirm`;
- delegated approval and standing rules are refused for that action: `matchText` runs before `renderConfirmPhase` (keeping D44(c)'s confirm-before-approval order), and its verdict is passed to `approvalPhase`, never put on `PlannedAction` (I3); when it escalates, `approvalPhase` calls neither `standingRuleStep` nor `tryDelegatedApproval`, and it is their only caller (wave-2 draft creates are otherwise standing-rule eligible);
- the audit row records `guard_matches: <count>`.

No match → unchanged.

### 7. Docs

`cli-reference` (`nimbus guard`), agent-kit docs, `architecture` (customer-data guard section), `SECURITY-INVARIANTS` (I67), `roadmap` (rows 1–2 ticked with the reshaping), `CHANGELOG`, `CLAUDE.md`/`GEMINI.md` invariant and schema counts (currently stale there: they say I1–I65 and V116 while code is at I66 and V118 — re-derive both lists), `nimbus-file-map`.

## Approaches considered

- **What to stop (owner):** source-side identifier masking for agents (chosen) vs commit hook only with agent email as a bound vs masking as a later project. Masking is the only control that reaches an email the agent sends with its own tools.
- **Matching (owner):** identifiers only / text only / both (chosen) — the fixture leak is usually an identifier, the email leak usually pasted text.
- **Gateway down (owner):** block (chosen) vs warn.
- **Hook install (my call):** per repo, chaining an existing hook, vs global `core.hooksPath` (rejected: it replaces every repo's own hooks).
- **Overrides (owner, after the builder check):** owner HITL approval (chosen) vs a direct CLI command with agents-running-the-CLI as a bound.
- **Masking placement (my call):** one gateway-side wrapper keyed on the connection kind vs per-tool masking in the CLI MCP adapter (rejected: the adapter is client code an agent environment could replace; per-tool masking misses new tools).

## Stated bounds

- `git commit --no-verify`, or a repo without `nimbus guard install`, skips the hook.
- Rewording, summarizing or translating customer data defeats the text fingerprints; names are matched only from known name fields' values.
- Zendesk tickets carry numeric requester ids only, so their identifiers come from free text alone (emails and phones in the body).
- Chat messages whose author has no linked email are not marked.
- Masking covers every non-owner IPC kind and every HTTP bearer response; ChatOps, LAN/federation and shares keep their own gates.
- An agent with a shell that runs `nimbus` read commands talks to the gateway as `cli` and gets unmasked data; the kit deny rules reduce accidents only. Declared kind is an honesty-of-record mechanism (`ipc/server/client-kind.ts`), so a client that lies about being `cli` is unmasked too. What the agent cannot do is approve an override or a reveal from a shell without a terminal. An agent that drives a pseudo-terminal, or writes its own IPC client that reports a typed answer as `human`, can — the same bound every human-only consent in Nimbus has (`answerSource` is reported by the client).
- Reading the index's SQLite file directly bypasses everything (local-first: the owner's files are the owner's).
- A draft written outside Nimbus and sent with `gmail.draft.send` is not checked.
- Changing own domains or the public-webmail list needs `nimbus guard rebuild`.
- `nimbus panic` does not rotate the fingerprint salt.

## Left to the builder

Exact regexes and normalization; the common-phrase sampling bound; IPC payload shapes; where the Gmail profile address is persisted; the backfill job's batching; module split under the 500-line rule.
