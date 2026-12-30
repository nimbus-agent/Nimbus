# I75 — the record of a security threat is the owner's alone

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement:**

- **(a)** An incident record whose source is a security threat (`guardduty`) is listed, shown and made only on a connection that declared itself `cli` or `ui`, checked before anything is read. To the editor extension a threat is what any other item is, word for word, with and without a record. Every other kind of connection is refused.
- **(b)** Every other reader of incident records leaves these out: the handoff, the scorecard, the deploy check, the cascade, earlier and concurrent incidents, proposals, runbooks, drafts, the pushed on-call brief, the replay, the HTTP API. Each answers as if there were none.
- **(c)** Making or closing one tells no other program. No gateway event goes out, and the one notice on this computer holds a number and a severity, never a title, an account or an address.
- **(d)** The record names no person, address or key. Those are in `nimbus incident security`, which has the same rule about who may ask.

**Why:** a record of an attack in progress tells whoever reads it what was noticed and what was not. The people a handoff, a chat channel or a paired colleague reaches may be the ones affected, or the attacker with their account.

**Wired at:** `packages/gateway/src/ipc/incident-rpc/threat.ts` and `list.ts` beside it (clause (a)), `packages/gateway/src/incident/outage-records.ts` (clause (b)), `packages/gateway/src/incident/threat-engine.ts` (clause (c)), `packages/gateway/src/incident/threat-record.ts` with `packages/gateway/src/agents/_lib/threat-record-render.ts` (clause (d)).

**Static rule:** **D61** (see its section below).

**Anti-patterns:**

- Adding `guardduty` to `incident/trigger-sources.ts` "so that everything works for threats too": then everything built on that list, the push and the HTTP route included, serves them.
- Reading the table `incident_record` in a new report instead of `OUTAGE_RECORDS`.
- An error message for the editor that says a threat is one.
- Sending `incident.assembled` for a threat: it goes to every local connection.

**Enforced by:** `packages/gateway/src/security-invariants/i75-threat-records.test.ts` (from the sync to every kind of connection), `packages/gateway/src/incident/outage-records.test.ts` (every other reader, with the same record of an ordinary source as the control) and `packages/gateway/src/ipc/incident-rpc.threats.test.ts`.

**Stated bounds:** the finding itself is an item in the index, like a Wiz finding, and whoever may search the index can find it. The owner's own `nimbus query --sql` and a full backup read the table as it is. The kind of a connection is its own claim on a socket only this user can open (I63).

## D61 — the record of a threat is read through one file (tied to I75)

**Statement.** (`scripts/structure-audit/invariants/threat-records.ts`, `checkThreatRecords`; reported in `invariants/report-4.ts`.) Over non-test gateway source without the `testing/` folders, comments stripped:

- **`incident-record-read`.** The names `incident_record` and `incident_record_version` stand only in the store, in `incident/outage-records.ts` and `incident/owner-records.ts`, in the two engines' own selections (`incident/incident-selection.ts`, `incident/threat-selection.ts`) and in the V100 DDL. `incident-update/scribe.ts` may name the versions, to ask whether one of a record it already found exists.
- **`threat-record-door`.** Only `incident/threat-related.ts`, `ipc/incident-rpc/list.ts`, `ipc/incident-rpc/threat.ts` and the security incident brief (`agents/_lib/security-incident-ref.ts`, `security-incident-queries.ts`) import `incident/owner-records.ts`.

**Stated bounds.** A text scan: a name put together at run time evades it. The I75 test proves the behaviour. `incident/outage-records.ts` is a rule anchor.
