# I73 — what Okta's log says about colleagues stays in one table

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement:**

- **(a)** The events of the Okta System Log are stored in `identity_event` and nowhere else. None becomes an index item, so none is searched, embedded, shared, federated or served over HTTP, MCP or LAN, and none is given to a model.
- **(b)** Only the events of one fixed filter are asked for: security events, admin and policy changes, and sign-ins that failed. A successful sign-in is never read. Of an event the sixteen columns are kept and nothing else; a target is kept as an id and a type, without its name.
- **(c)** The rows go when the Okta connector's data is deleted or the connector is removed, when `okta.org_url` names another organization, and 90 days after the event. A pass that was stopped for a removal stores nothing afterwards.
- **(d)** A failed sync logs the status, never an event. A planted decoy (I69) in an event is reported and not stored.
- **(e)** `okta_user_get`, which reads one account's login, status and last sign-in, exists for the approval prompt of the two Okta writes. `share.replay` refuses it (`isReplayableToolId`), since a share file can come from someone else.
- **(f)** One feature reads the events: the brief `nimbus incident security`. It is served only to a `cli` or `ui` connection, to the session that asked, never over the LAN, HTTP, MCP or ChatOps. No model is ever given it, not even a local one.

**Why:** these rows say when a named colleague failed to sign in, from which address, and who changed whose rights. The owner needs them in an incident; no other feature does, and most features of an index exist to spread what it holds.

**Wired at:** `packages/gateway/src/identity-events/store.ts` (the only writer and the erasure), `packages/gateway/src/connectors/okta-events.ts` (the filter and the columns), `packages/gateway/src/connectors/okta-sync.ts`, `packages/gateway/src/index/item-store.ts` (the eraser, which both owner erasures reach, rule `service-erasure`), `packages/gateway/src/share/read-tool-registry.ts` and `packages/gateway/src/ipc/share-rpc.ts` (clause (e)), `packages/gateway/src/agents/_lib/security-incident-ref.ts`, `packages/gateway/src/agents/_lib/security-incident-queries.ts` and `packages/gateway/src/ipc/agents-rpc/handlers-security-incident.ts` (clause (f)).

**Static rule:** **D59** (see its section below).

**Anti-patterns:**

- Making an event an item "so that search finds it": every surface that reads items would then serve it.
- Widening the filter to successful sign-ins: that is a log of where everybody was.
- Putting an Okta reply into an error or a log line.
- Passing a synthesis runner to the brief: a model is given the whole findings, not only the section it may reword.

**Enforced by:** `packages/gateway/src/security-invariants/i73-identity-events.test.ts`, with `packages/gateway/test/unit/connectors/okta-events.test.ts` and `packages/gateway/test/integration/connectors/okta-sync.test.ts`.

**Stated bounds:** the table is in the index database file, so a full local backup and the owner's own `nimbus query --sql` read it, as they read everything else in it. Nothing was run against a real Okta organization. A login that an event names stays for the 90 days even when the account is deleted in Okta.

## D59 — Okta's events have one table and few doors (Phase 12 Wave 3; tied to I73)

**Statement.** (`scripts/structure-audit/invariants/identity-events.ts`, `checkIdentityEvents`; reported in `invariants/report-4.ts`.) Over non-test gateway source, comments stripped:

- **`identity-event-table`.** The name `identity_event` is written only in `identity-events/store.ts` and in its migration.
- **`identity-event-door`.** The store is imported only by the Okta sync, by its registration, by the eraser and by the two files of the security incident brief that read it.
- **`identity-event-erase`.** `index/item-store.ts` calls `eraseIdentityEventsForService` when it deletes a service's items, which both owner erasures do (D24 rule `service-erasure`).
- **`identity-event-item`.** No `connectors/okta-*.ts` calls `upsertItem` or `upsertMapped`.

**Stated bounds.** A text scan: a table name put together at run time evades it. The I73 tests prove the behaviour. `identity-events/store.ts` is a rule anchor.
