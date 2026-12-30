# What left the machine and who approved it

The ledger of outgoing requests, proofs from it, and the audit log. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## Egress Ledger & Provenance

Prove what (if anything) a query sent off your machine, and inspect the append-only egress ledger — Phase 6 / S1 (PR #698), behind invariant `I29`. Every gated action appends exactly one `egress_ledger` row at the executor chokepoint **before** the connector dispatch (a `blocked` row on a denied action; an append failure aborts the dispatch). The ledger is BLAKE3-hash-chained and append-only; its head advances if — and only if — a real outbound action ran. Verification is offline and timing-safe (invariant `I10`). The only mutation of `egress_ledger` is the owner-HITL-gated `nimbus egress prune`, which writes a continuing tombstone rather than rewriting history.

### `nimbus prove "<query>"`

Run a query and prove its outbound footprint. The command snapshots the ledger head **before** the query, runs it through the same blocking agent path as `nimbus ask`, snapshots the head **after**, and prints the delta:

```text
outbound egress events during this query, in the covered classes: N
```

A count of `0` means the query was answered from the local index without any authorized outbound event **in the covered classes** — the classes named in the `(scope: …)` clause the same line prints. The count is of authorized events only: an action that was stopped (an approval that was declined) is a `blocked` ledger row, is not counted, and can be in the window while the count is `0`; `nimbus egress` lists it. A `0` is not a claim that no packet left the machine either: traffic outside those classes is not ledgered and does not appear in this count, for example the update check, the download of the search model, a share handed to a teammate's gateway, or a connector call made for a teammate. The `not observed:` line names the classes that no row is written for. A non-zero count is followed by the per-event egress report (see `nimbus egress` below) so you can see exactly what went where.

| Flag | Effect |
| --- | --- |
| `--receipt` / `--sign` | Sign the printed egress report with the gateway's egress-attestation key (prints a `receipt: digest=… sig=…` line) when the count is non-zero. |
| `--json` | Print the gateway's `egress.proveWindow` reply for the window as JSON (`rows`, `completeness`, `verify`, and `receipt` with `--receipt`) and nothing else, as `nimbus egress --json` does. The exit code is the text form's: `1` for a window that cannot be proven. |

```bash
nimbus prove "what did Alice say about the launch?"
# outbound egress events during this query, in the covered classes: 0 (scope: …)
#   not observed: peer, session

nimbus prove "open a GitHub issue for the flaky test" --receipt
# outbound egress events during this query, in the covered classes: 1 (scope: …)
#   not observed: peer, session
#   2026-06-21 14:03:11  github.issues.create         authorized
# receipt: digest=… sig=…
```

The first positional non-flag argument is the query; flags may appear in any position. `--since <dur>` is a window, never the query: with no query, `nimbus prove --since 7d` reports the ledger window that starts that long ago, as one headline (`… in this window …`) and that window's rows, from a single `egress.proveWindow` call. A window is provable only when a readable boot marker at or before its start covers it: a window that starts before the ledger's first boot marker (`--since 7d` on an install two days old), or one whose covering marker was written by a different binary version, prints `indeterminate` and exits `1`. In the first case the line names that marker's time and what to run instead: `nimbus egress` with no `--since`, which counts from the ledger's start, or a window that starts after that time.

With no query and no `--since`, `nimbus prove` reports the whole ledger: the same headline and rows as `nimbus egress`. (Until 2026-12-24 it asked about an empty window and always printed `0`.)

### `nimbus prove --by-proposer [--since <dur>] [--proposer <label> | --proposer=<label>] [--json]`

Report what outside agents (MCP clients) proposed and what happened to it, grouped by the label each client sent. It runs no query, calls only `audit.proveByProposer`, and checks both tamper-evident ledgers (the audit log and the egress ledger) against each other, capture by capture. A positional argument is a usage error, and so is `--receipt` or `--sign`: a signature over a report grouped by labels the clients chose themselves would read as signed proof of who acted.

| Flag | Effect |
| --- | --- |
| `--since <dur>` | Only proposals with activity in the last `7d`, `24h`, `30m`, ... (the CLI turns the duration into epoch milliseconds). The gateway finds the proposals the window touches and reads each one's whole history, so older history does not use up the row cap. Default: the whole audit log, where the cap is a real limit. |
| `--proposer <label>`, `--proposer=<label>` | Only the group whose label is this text, as the client declared it (compared after the same redaction the audit log applies, and escaped like the prompt). The completeness result and the exit code are never filtered. If no group has the label, the command says so and how many groups the window holds. Use the `=` form for a label that starts with `--` (`--proposer=--nightly`); the space-separated form refuses a value that looks like a flag. `--since` and `--proposer` may each be given once. |
| `--json` | The gateway's reply as JSON (`labelsVerified: false`, `groups`, `scanCut`, `completeness`). |

Each group counts: proposed, refused at submit, approved (by the executor's gate), declined, executed, failed, expired, waiting, authorized writes in the egress ledger, and the number of connections that sent the label. "Authorized writes" counts the egress rows in the window with result `authorized` whose method is the proposal's own write type; its before-state reads, prepare reads and change-set discards are not counted, so a checked proposal contributes at most one and the number can never exceed the proposals accepted. Every label is printed in quotes after the word `UNVERIFIED`, on one line, with control characters removed; a proposal with no label reads `(no label)`.

```text
Actions proposed by outside agents (MCP), by proposer: since 2026-11-07 00:00:00 UTC
Every label below is the client's own claim and is UNVERIFIED: any program can send any label, and a label does not identify a program.

UNVERIFIED label "claude-code" (declared)
  proposed 5, refused at submit 1, approved 3, declined 1, executed 3, failed 0, expired 0, waiting 0
  authorized writes in the egress ledger: 3; connections: 1 (an id lasts one gateway run)
UNVERIFIED label (no label) (declared)
  proposed 1, refused at submit 1, approved 0, declined 0, executed 0, failed 0, expired 0, waiting 0
  authorized writes in the egress ledger: 0; connections: 1 (an id lasts one gateway run)

Both ledgers agree for the 6 proposal(s) checked.
Not checked: 2 proposal(s) accepted before this version recorded the label source; 0 gate row(s) older than the newest egress prune.
You can conclude: these proposals were recorded, the owner's gate decided this many of them, and both ledgers agree capture by capture.
You cannot conclude which program sent them, whether the remote service applied a write, anything an agent did with its own credentials, or anything that never reached the executor.
```

The proof is `indeterminate` and the command exits 1 when the two ledgers disagree about a proposal (a mismatch, listed by code and capture id), an audit row cannot be read, the scan stopped at its row cap, either hash chain fails to verify, or no boot marker covers the window. Each cause prints its own sentence. The row cap is 50,000 rows per ledger, counted over the proposals the window selects (not over older history), and the cut sentence names the ledger that reached it (`The scan stopped at its row cap on the audit log`). If the window itself selects more than that, narrow `--since`. When nothing in the window could be compared (every proposal accepted before this version or older than an egress prune, or none at all) the report says `Nothing in this window could be checked`, prints no agreement conclusion, and exits 0. Egress rows in the reserved `agent:` range that name no capture (this version never writes one) are counted on a line of their own and do not make the proof indeterminate.

```text
UNVERIFIED label "claude-code" (declared)
  proposed 5, refused at submit 1, approved 3, declined 1, executed 3, failed 0, expired 0, waiting 0
  authorized writes in the egress ledger: 3; connections: 1 (an id lasts one gateway run)

INDETERMINATE: this report is not proof, for these reasons:
  - The audit log and the egress ledger disagree about at least one proposal (listed below).
    audit_row_without_egress_row  cap_00000000000000000000000000000001
Not checked: 0 proposal(s) accepted before this version recorded the label source; 0 gate row(s) older than the newest egress prune.
You can conclude nothing from this report until the reasons above are resolved.
You cannot conclude which program sent them, whether the remote service applied a write, anything an agent did with its own credentials, or anything that never reached the executor.
```

Stated bounds: a label is the client's own claim and nothing verifies it; a connection id lasts one gateway run and does not identify a program; the report cannot show an action that never reached the executor, whether the remote service applied a write (the egress row precedes the call), or anything an agent did with its own credentials; rows older than the newest egress prune and proposals accepted before this version are counted as not checked. A gate row counts as pruned only below the prune's cutoff, which is the smallest of the tombstone's recorded `before` (an unhashed field), the timestamp of the oldest surviving non-tombstone egress row (hashed, so it cannot be edited without breaking the chain) and the tombstone's own timestamp, so editing the recorded `before` cannot hide a missing egress row. The proof verifies both hash chains from the start on every call, in pages so memory stays bounded, but its time grows with the length of the two ledgers and the gateway does that work on its request path. A gateway older than this version answers "too old" and the command exits 1.

### `nimbus egress` / `nimbus egress verify`

`nimbus egress` (no subcommand) prints the egress report: the outbound-event count with the classes it covers, and one line per ledger row (`timestamp`, `method`, `result status`). The count is of authorized outbound events only. The listing shows the rows in the window of every kind, so it can be longer than the count, and it is one page: the oldest 1000 rows. When the window holds more, a last line says how many rows are shown of how many; the count is always of the whole window. In the listing a blocked row shows `blocked`, and the ledger's own records (a gateway start `egress.boot`, a prune tombstone) show `marker, not counted`. Before printing, the chain is verified offline; if the chain is **degraded/unverifiable** the report prints `indeterminate` and exits non-zero — it never reports a false `0` (a broken chain is unverifiable, not proof of no egress).

`nimbus egress verify` runs the standalone offline integrity check and prints `[ok]` with the number of ledger rows it checked (every row, markers and blocked rows included, so it is larger than the outbound count above), or `[FAIL]` with the row index of the chain break (timing-safe comparison, invariant `I10`).

| Flag | Effect |
| --- | --- |
| `--since <dur>` | Restrict the report to events newer than the duration (`24h` / `30m` / `7d` — the shared `--since` grammar, same as `nimbus query --since`; `nimbus audit` has no `--since`). |
| `--json` | Emit the full result (rows, completeness, verify status, receipt) as JSON. |
| `--sign` | Attach a signed attestation receipt to the report. |

```bash
nimbus egress
# outbound egress events in this window, in the covered classes: 3 (scope: …)
#   not observed: peer, session
#   2026-06-21 09:11:58  egress.boot                  marker, not counted
#   2026-06-21 09:12:04  slack.messages.send          authorized
#   ...

nimbus egress --since 24h --json
nimbus egress verify
# [ok]   egress chain integrity — 128 ledger rows verified (every row: markers and blocked rows as well as outbound events)
```

### Owner approvals with no terminal

One rule covers every approval that only a person can give (OR-P2-NOTTY). Before anything is sent to
the gateway the command checks for an interactive terminal (stdin **and** stdout are TTYs). With none
it prints `<command> needs an interactive terminal for owner approval`, exits `2` and sends nothing,
so no prompt is raised that nobody can see or answer. The commands that follow it:

| Command | Scripted consent (`--yes`, `--script-consent-source`, `NIMBUS_SCRIPT_CONSENT_SOURCE`) |
| --- | --- |
| `nimbus exec`; `nimbus computer` (browser and terminal); `nimbus tool create` and `nimbus tool save`; `nimbus approvals <id>`; `nimbus extension approve` | Not accepted: a person only. The terminal check always applies. |
| `nimbus egress prune`, `nimbus extension install` (registry), `extension update`, `extension downgrade` | Accepted via `NIMBUS_SCRIPT_CONSENT_SOURCE`; the terminal check is skipped when one is set. |
| `nimbus extension install <path>`, `extension rehash` | `--yes` or `NIMBUS_SCRIPT_CONSENT_SOURCE` skips the check. |

A prompt that IS shown and never answered is cut off after one fixed bound, **120 seconds**, shared by
every owner prompt (the generic consent channel, code execution, computer-use, generated tools, shares).
It is recorded as **no answer**, never as a denial: the audit row says `no_answer` (or the HITL reject
reason `no answer (the prompt timed out)`), and the CLI prints `no answer (the prompt timed out)`
instead of "denied by owner". A refusal or an unanswered prompt never approves anything. Exit codes for
these commands: `2` for a usage error or a refusal that sent nothing, `1` for a denial or no answer.

The prompt lists the details of an action as labelled lines, one fact per line (an epoch-millisecond
timestamp such as `beforeTs` is shown as an ISO date), not as one JSON line. A user-MCP call keeps its
verbatim JSON line, because there the exact input is what you approve.

### `nimbus egress prune (--before <ISO|epoch> | --older-than <duration>)`

Trim old ledger rows under retention. This is the **sole** mutation of `egress_ledger` and is gated by the LOCAL owner's HITL approval (it prompts inline; deny removes nothing). With no interactive terminal and no scripted consent it prints `nimbus egress prune needs an interactive terminal for owner approval`, exits `2` and sends nothing; a prompt nobody answers within 120 seconds prints `[no answer] no answer (the prompt timed out) — nothing removed` and exits `1` (the audit row records the refusal as "no answer", not as a denial). The prompt shows the cutoff as an ISO date. Rather than rewriting the hash chain, prune writes a **continuing tombstone** so verification of the remaining chain still holds. Provide the cutoff in exactly one of two **mutually exclusive** forms — supplying both is an error:

| Flag | Effect |
| --- | --- |
| `--before <ISO\|epoch>` | Absolute cutoff: an ISO date (`2026-01-01`) or an epoch-millisecond integer. Rows at/after the cutoff are kept. |
| `--older-than <duration>` | Relative cutoff: `now − duration` (`7d` / `24h` / `30m`), reusing the shared `--since` duration grammar. |

```bash
nimbus egress prune --older-than 30d
# [ok] pruned 42 egress rows (tombstone written)

nimbus egress prune --before 2026-01-01
# [denied] prune not approved — nothing removed   (HITL deny)
```

---

## Audit

### `nimbus audit`

Show the local audit log. Every action the agent takes — including every HITL decision — is recorded here before execution. Timestamps are **UTC** (the column header reads `Timestamp (UTC)`), unlike `nimbus schedule list`, which prints local time.

```bash
nimbus audit
nimbus audit --limit 100
nimbus audit --json
nimbus audit --limit 100 --json | jq -r '.[] | select(.hitlStatus == "rejected") | .actionType'
```

**Where an approval came from.** Every prompted decision records an `answerSource` in the row's `actionJson`: `human` (you answered at the terminal or in the desktop popup), `auto` (`--yes`, or a caller that had already asked you), `script` (`--script-consent-source` / `NIMBUS_SCRIPT_CONSENT_SOURCE`), `unknown` (a client that reported none), `delegate` (a delegated approval) or `remote` (ChatOps). It is reported by the client, so treat it as evidence, not proof; an unrecognised value makes the gateway deny the request. `--json` shows it inside `actionJson`.

`--limit` (default 50) and `--json` are the only flags the unfiltered command parses (`--door` and `--proposer` switch to the door view below). There is no `--service` or `--since` **filtering** here — such arguments are silently ignored, and the most recent `--limit` rows are returned regardless; `--json` changes the rendering only, never the row set.

**Columns:** `Timestamp`, `Action`, `Status` (`approved` / `rejected` / `not_required` / `standing_approved`; the last is an action a live standing rule approved, see [`nimbus approve`](./coding-agents.md#nimbus-approve)), `Reason` (the HITL reject reason from `action_json`; `—` when absent).

**`--json` shape.** A JSON array of the raw `audit.list` rows: `{ id, actionType, hitlStatus, actionJson, timestamp }`, newest first, honouring `--limit` (default 50). `actionJson` stays the **string** the chain stored — it is not parsed for you, so a row whose payload is malformed still appears rather than being dropped; the human table's "Reason" column is that string's `hitlRejectReason` field. `--json` applies to the listing only; `nimbus audit verify` and `nimbus audit export` have their own output contracts.

---

### `nimbus audit --door <agent|model|workflow|other> [--proposer <label> | --proposer=<label>] [--since <dur>] [--limit N] [--json]`

List the audit rows that came through one door, newest first, from `audit.listByDoor`. `agent` is an outside MCP agent's proposal (the executor's row and the rows of its before-state reads, prepare read and change-set discard), `model` is Nimbus's own model, `workflow` is a saved workflow run, and `other` is every row the gateway does not mark with a door (the owner's own commands, ChatOps, delegates and the gateway's own actions): it is not claimed to be the owner's. `--proposer <label>` implies `--door agent` and is a usage error with any other door. `--limit` takes 1 to 1000 (default 100). Use `--proposer=<label>` for a label that starts with `--` (`--proposer=--nightly`); the space-separated form refuses a value that looks like a flag. Each option may be given once. This command is a filtered listing of `audit_log`: it compares nothing against the egress ledger and does not verify a chain (use `nimbus prove --by-proposer` for that). The unfiltered `nimbus audit` is unchanged.

```text
Audit rows through the agent door, newest first.
Every label is the client's own claim and is UNVERIFIED; it does not identify a program.
Timestamp            Action                       Status            Capture                              Label / reason
--------------------------------------------------------------------------------------------------------------
2026-11-14 08:30:00  github.pr.merge              approved          cap_00000000000000000000000000000001 UNVERIFIED label "claude-code"
2026-11-14 08:29:00  github.pr.merge.before.read  not_required      cap_00000000000000000000000000000001 (sub-step of the proposal)
2026-11-14 08:00:00  slack.message.post           rejected          cap_00000000000000000000000000000002 UNVERIFIED label (no label)  reason: user-cancelled
```

A row from before this version has no label and reads `UNVERIFIED label not recorded (older row)`. When the scan reached its row cap (100,000 audit rows examined, newest first) the output ends with `The scan was cut at its row cap: older rows were not examined.` With `--proposer` and no matching row it says `No row through the agent door in this window has the label "..."`, not that the door was empty. The label is compared as `prove --by-proposer` compares it, after the audit log's redaction. Like the proof, this view needs a connection that declared the `cli` or `ui` kind, which the command does first.

### `nimbus audit replay <incident-id> [--json]`

```bash
nimbus audit replay inc_0123456789abcdef
nimbus audit replay pagerduty:PXXXXX --json   # the full stored record of every version
```

Rebuilds what happened for one incident record from stored rows only (Phase 10 IC4): each **record version** (its assembly time, hash and the core keys that changed from the one before); each **Nimbus action linked to the record** (the actions the engine ran for it; the first producer of one is the remediation slice, so a record has none until then and the output says `No linked actions.`), grouped with the before-state and prepare reads run for it, with the verdict, who answered (`human`, `remote`, ...), the typed-confirmation outcome, the **prompt text exactly as shown to you** (up to 1,600 escaped characters, credential-redacted, `(cut)` when longer; its SHA-256 is of the text as shown, so it cannot be recomputed from the redacted stored text) and the egress row written beside the audit row (paired by order within the same millisecond and action type; `pairing ambiguous` when counts differ, `summary_mismatch` when the unhashed summary head does not name the record); the proposals section (`No proposals are recorded before IC5.`); and the **verification**: the audit and egress hash chains are verified over the rows the replay read, from the row before the first one read (its stored hash is the anchor) to the last, and the range is printed (`audit chain: ok over rows after #4 up to #9 (2 read, 5 verified)`), never a bare "verified". A replay prints the same bytes twice on one database. The prompt text of an incident-linked action is also in `nimbus audit export` and the audit shipper (owner ruling OR-IC4-2); every other action's audit row keeps the hash only.

**Exit codes.** `0` both chains verified over the range read (or nothing was read); `1` a chain is broken in the range (the break is printed with the rest of the replay); `2` the id names no record. Needs a connection that declared `cli`, `ui` or `editor`; not available over LAN or to the desktop renderer. Backed by the `audit.replay` method.

---

### `nimbus audit standing`

```bash
nimbus audit standing [<rule id>] [--json]
```

The fires of one standing rule, or of every rule, oldest first: the time, rule id, fire id, action type and the audit row that recorded it (`#<id>`), or `NO AUDIT ROW` for a fire the log has no row for (a claim whose audit write failed uses up one action of the ceiling and dispatches nothing). `--json` prints the raw `standing.fires` result. Each fire is joined to its `standing_approved` audit row by the fire id inside the row's hashed JSON (`standingRule.fireId`).

---

### `nimbus audit verify`

Verify the BLAKE3 chain integrity of the audit log. Each row stores `row_hash = BLAKE3(prev_hash || canonical_row_bytes)`; this command walks the chain and reports the first break, if any.

```bash
nimbus audit verify              # Verify chain since the last successful checkpoint
nimbus audit verify --full       # Verify the entire chain from row 1
```

Without `--full`, a row changed after an earlier check is not looked at again, and the output says so. `--full` is the only flag `audit verify` reads; there is no `--since` / row-id start.

**Exit codes:** `0` = chain intact, `1` = break detected (output names the first broken row id and the reason — e.g. `prev_hash mismatch`, `row_hash mismatch`, `missing predecessor`).

**An entry without a checksum.** Up to 12.27.0, `nimbus db repair` wrote its own entry (`db.repair`) without its hashes. `audit verify` names such a row, checks the entries before and after it, and still exits `1`: whether entries are missing at that place cannot be proved. `nimbus audit replay` and `nimbus prove --by-proposer` say the same when the row is in their range. Nothing in the log is changed. Any other row without its hashes is a break.

A break indicates either tampering or unsynchronized writes. A break is a hard finding — file an internal issue and capture a `nimbus audit export` snapshot before any other action.

---

### `nimbus audit export`

Export the full audit log, however long, as a JSON array, oldest row first. Suitable for backup, compliance handoff, or external SIEM ingestion.

```bash
nimbus audit export --output ./audit-2026-04-30.json
```

The exported payload includes `row_hash` and `prev_hash` for each row, so the chain can be re-verified offline. The output file is written with `Bun.write` and overwrites without prompting — pick a fresh path.
