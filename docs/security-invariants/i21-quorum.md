# I21 — quorum counts only DISTINCT authenticated peers; a denial fails closed

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement:** `engine/quorum/quorum-coordinator.ts` (`QuorumCoordinator`) resolves `approved` only after N **distinct** peer ids approve within the window — a `Set` dedupes, so the same peer voting twice cannot satisfy a 2-of-N quorum. A single explicit denial aborts immediately (`denied`), and window expiry yields `failed`. The responder peer id is the NaCl-authenticated session id forced by the LAN transport (I17/R1) — never trusted from the request body — so a remote peer cannot impersonate a second approver.

**Wired at:**

- `packages/gateway/src/engine/quorum/quorum-coordinator.ts` — distinct-peer `Set`, deny-aborts, window timeout.
- `packages/gateway/src/ipc/federation-rpc.ts` `federation.quorumRespond` — feeds the coordinator with the transport-forced authenticated peer id.
- Runtime test in `packages/gateway/src/security-invariants/i21-quorum.test.ts` — the `I21` describe block (a peer approving twice does not satisfy a 2-of-N quorum).

**Anti-pattern:** counting approvals by request count rather than distinct peer id; trusting a body-supplied responder id for quorum; treating a timeout or a partial set as approval.

**How to comply:** count distinct authenticated peers only; force the responder id from the authenticated session; fail closed on denial or timeout.

**Phase 12 Wave 5 (2026-12-21), `nimbus panic`:** panic and `team.revokePeer` change no quorum rule, but they remove the pairings quorum votes are authenticated over: a revoked peer's LAN session is cut at its next record (I56), so it can cast no further vote.
