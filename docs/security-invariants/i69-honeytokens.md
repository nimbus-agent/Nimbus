# I69 — a planted decoy never leaves through a Nimbus door, and each sighting is told

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement:** A decoy credential registered by `nimbus honeytoken plant`, in any form `findHoneytokens` can read, is refused, or taken out, at every site below. Each refusal, log line and cloud item that held one writes a `honeytoken.hit` audit row and raises an alert that only a person's own answer ends. No record holds the value. The record is queued in memory and written a moment later, tried again when the write fails: a gateway that crashes in between loses the record, never the refusal.

| Site | What happens |
| --- | --- |
| Any action: `runGateChecks` (its first check), `readBeforeOnly`, `checkTerraformDrift` (`engine/executor.ts`) | refused unasked; the audit row (`rejected`) and the ledger row (`blocked`) carry no payload |
| Code to run: the definition, the request, the script read from a file (`exec/exec-gate.ts`) | refused before consent |
| Computer use: opening a session, an action, the terminal line once complete (`computer-use/cu-gate.ts`) | refused before classification, consent or actuation |
| A generated tool's request, before and after its credential is added (`toolgen/toolgen-broker.ts`) | refused; one `blocked` egress row with the host left out |
| An IPC request from any client (`ipc/server/server.ts`) | a fixed "Internal error"; `guard.checkStaged` looks at its own lines instead, so it can name them |
| An HTTP request: path, query, headers, body (`honeytoken/http-check.ts`) | 400 with a fixed body; a body over 16 MB is refused with 413 |
| A prompt, an agent turn or text to embed for a non-local model (`egress/*-egress.ts`) | `HoneytokenBlockedError`, one `blocked` egress row |
| A chat post or typed-confirmation dialog (`egress/chatops-egress.ts`) | `HoneytokenBlockedError`, nothing posted |
| A share, made or forwarded (`share/share-gate.ts`, `share/share-forward.ts`) | rejected before the owner is shown it |
| A LAN peer's request, and the answer to it (`ipc/lan-server.ts`) | a fixed "Internal error"; the answer is sent without the value |
| A child's environment (`extensions/spawn-env.ts`) | throws; nothing is started |
| A log line, and the last line of a gateway that dies (`platform/gateway-log-file.ts`) | written without the value |
| An item from a cloud service (`index/item-store.ts`), before anything is derived from it | stored without the value |
| An IPC frame or an HTTP answer | sent without the value, with no alert. Exempt: a `cli` or `ui` connection that completed the key-file proof (I62), since the owner may have indexed the planted file |
| A commit checked by the guard's hook (`ipc/guard-commit-rpc.ts`) | blocked; `guard.allow` does not cover it |

`honeytoken.*` says which files hold decoys and can remove them, so it runs only for `cli` and `ui` on a proven connection (`needsProvenConnection`), and is refused over LAN. `honeytoken.acknowledge` is in the frozen HITL set and owner-only: no delegate, standing rule, script or agent ends an alert.

**Why:** a coding agent or a thief that reads files it was not asked to goes for credentials first. A fake one that nothing legitimate uses gives a signal with almost no false alarms. The signal is lost if the value itself ends up in a log or a table, where a reader could learn which strings are decoys.

**Wired at:** `packages/gateway/src/honeytoken/match.ts` (the matcher), `packages/gateway/src/honeytoken/report.ts` (the queue and `caughtHoneytoken`), `packages/gateway/src/honeytoken/honeytoken-boot.ts` (loaded before anything listens, syncs or writes an item), and the sites in the table.

**Static rule:** **D55** (see its section below).

**Anti-patterns:**

- Checking after consent, after a ledger row that quotes the request, or after a value was derived from the text.
- Telling whoever sent it that the value is a decoy, in an error, a tool result or a placeholder (`[REDACTED]`, `CONTENT_REFUSED`): it would learn which value to avoid. The commit hook is the exception, since the owner must know which line to take out.
- Reporting through the logger, or writing the audit row inside the caller's transaction.
- Putting the matched text, a URL or a path segment in `detail`.
- Treating a declared `cli` kind as proof when deciding who may see a decoy.

**Enforced by:** `packages/gateway/src/security-invariants/i69-honeytokens.test.ts` (every in-process site, each with a look-alike that was never planted and passes, and a read of every table for the value) and `packages/gateway/src/security-invariants/i69-honeytokens.ipc.test.ts` (the socket), and `packages/gateway/src/security-invariants/i69-honeytokens.outbound.test.ts` (chat, shares, a LAN peer, the last log line). `packages/gateway/test/e2e/honeytoken.e2e.test.ts` plants with the real CLI, sends the value from an agent's connection to a real gateway, and looks for it in every file, log and output afterwards.

**Stated bounds:**

- **Only what passes through Nimbus.** Other programs' traffic, files and environment are not watched. A decoy used elsewhere is seen only if it later shows up in something Nimbus indexes.
- **Only readable forms.** Plain, percent-encoded or JSON-escaped. A value that is split, encoded another way or encrypted is not found, nor is an AWS secret with other letters or digits joined to it; a value streamed in pieces to an unproven `cli`, `ui` or `editor` connection is not put together first.
- **Not every text.** A child's arguments and input are checked only through the sites above; text that a connector's depth setting leaves out, and items written outside `upsertIndexedItem`, are not.
- **Detection can be off.** If the Vault no longer holds the salt, nothing is matched; `nimbus status` and `nimbus doctor` say so, and `nimbus honeytoken remove` asks the owner to delete the lines by hand, since a decoy can no longer be told from their own value. A Vault that cannot be read when the gateway starts is read again every minute; until it answers, a planted value is not looked for.
- **An encrypted data export** the owner makes is not searched.
- **A program that can read the owner's key file is the owner** (I62's own bound).

## D55 — the sites that look for a planted decoy (Phase 12 Wave 4; tied to I69)

**Statement.** (`scripts/structure-audit/invariants/honeytoken-sites.ts`, `checkHoneytokenSites`; reported in `invariants/report-4.ts`.) Over non-test gateway source, comments stripped:

- **`honeytoken-site-missing`.** Every site under I69 calls its check as often as `HONEYTOKEN_SITES` says.
- **`honeytoken-bare-logger`.** `pino(` is called only in `platform/gateway-log-file.ts`, whose loggers all redact. Any other gateway logger comes from `scrubbedPino`.

**Stated bounds.** A text scan over a list kept by hand: it finds a check that was taken out, not a new way out that never had one, and it does not prove the check runs first. The I69 tests prove the order. `honeytoken/match.ts` is a rule anchor.
