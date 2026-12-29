# I19 — team-vault secret injection is intrinsic to the invoke gate; leak-proof and fail-closed

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement:** A team-scoped credential is consumed ONLY through `federation/invoke-gate.ts` (`answerFederatedInvoke`): identity (I18) → live RBAC grant check → the I22 connector allowlist (for a peer; asked again after quorum) → quorum (if configured) → run the tool. The gate is **principal-polymorphic** — the principal is either an inbound **peer** (the federated path) or the **local operator** (a single gateway whose own `[connectors.<name>] credential = "team"` warehouse/BI sync sources its secret from Team Vault); both reach the identical fail-closed secret chokepoint. The secret bytes are never in the gate's scope — they are read from the OS Vault under the `teamvault.<entry>.<connectorKey>` keyspace and injected into an EPHEMERAL connector subprocess's env by `teamvault/team-tool-invoke.ts` (`invokeTeamTool` for a single call, `invokeTeamToolList` for a paginated `_list` drain over one `teamvault/connector-session.ts` session) + `teamvault/team-tool-spawn.ts`, which reuse the existing per-service spawners (so `extensionProcessEnv` (I1) and `wrapServerSpec` (I15) still apply). The gate returns only the leak-proof result (`{ ok, result }` for a peer; the drained items for a local-operator list); the secret is never returned, logged, or placed on any outbound payload or indexed row. The path is **fail-closed**: a missing team secret, an OAuth-only/unknown service, or a missing grant aborts BEFORE any spawn — it never falls through to the operator's own local credential.

**Wired at:**

- `packages/gateway/src/federation/invoke-gate.ts` `answerFederatedInvoke` — the sole consumption path; consulted by `federation.invoke` in `ipc/federation-rpc.ts`.
- `packages/gateway/src/teamvault/team-tool-invoke.ts` — fail-closed secret resolution (`invokeTeamTool` + the paginated `invokeTeamToolList`); the secret value never enters this scope or the return.
- `packages/gateway/src/teamvault/connector-session.ts` — the spawn-once / N-calls primitive (`withConnectorSession`) that binds the secret to a single ephemeral connector session for the whole drain.
- `packages/gateway/src/teamvault/team-vault-view.ts` — read-only Vault overlay scoping reads to one entry's keyspace; never falls through to the operator's key, never writes.
- `packages/gateway/src/teamvault/team-vault-keys.ts` — the ONLY module that composes the `teamvault.` Vault-key prefix.
- Enforced statically by **D15** in `scripts/structure-audit/check-nimbus-invariants.ts` — any file outside `team-vault-keys.ts` (non-test) that composes the `"teamvault."` key prefix literal causes `audit:invariants` to exit 1.
- Runtime test in `packages/gateway/src/security-invariants/i19-team-vault-invoke.test.ts` — the `I19` describe block (gate routing + fail-closed-before-spawn).

**Anti-pattern:** reading a team secret into the gate/IPC scope or returning it; running a team tool with the operator's own credential when the team secret is absent; composing a `teamvault.` key outside `team-vault-keys.ts`; a team-tool path that bypasses `answerFederatedInvoke`.

**How to comply:** add team-tool execution only behind `answerFederatedInvoke`; resolve team secrets only via the read-only view; keep the `teamvault.` prefix in `team-vault-keys.ts`; fail closed on any missing input.

**Phase 12 Wave 5 (2026-12-21), `nimbus panic`:** panic's `federation_grants` step also revokes every team-vault grant (`TeamVaultStore.revokeAll`), and `team.revokePeer` revokes one peer's. The Team-Vault entries themselves are never deleted (they are shared with the team, and deleting them locally revokes nothing at Slack or Teams); the rotation list names each entry and credential kind for the owner to rotate.
