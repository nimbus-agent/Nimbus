# I21 — quorum counts only DISTINCT authenticated peers; a denial fails closed

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement:** `engine/quorum/quorum-coordinator.ts` (`QuorumCoordinator`) resolves `approved` only after N **distinct** peer ids approve within the window — a `Set` dedupes, so the same peer voting twice cannot satisfy a 2-of-N quorum. A single explicit denial aborts immediately (`denied`), and window expiry yields `failed`. The window is the rule's `window_seconds`, or less when the asking gateway does not wait that long (the tool must still run and its result travel back); when that gateway hangs up, the vote ends as `failed` at once and a later vote runs nothing. The responder peer id is the NaCl-authenticated session id forced by the LAN transport (I17/R1) — never trusted from the request body — so a remote peer cannot impersonate a second approver. An answer given on this computer counts as the owner's own, `self`, however often it is given; any other name is refused (`-32602 ERR_VOTE_ONLY_AS_SELF`). Until 2026-12-29 a local caller could write any name (`nimbus team approve --as <peer>`), so one person could fill a rule of two. **Stated bound:** no program Nimbus ships sends a colleague's vote over the network yet, so a rule that needs two or more people is met by nobody today: the window ends and the tool does not run.

**Wired at:**

- `packages/gateway/src/engine/quorum/quorum-coordinator.ts` — distinct-peer `Set`, deny-aborts, window timeout.
- `packages/gateway/src/ipc/federation-rpc.ts` `federation.quorumRespond` — feeds the coordinator with `answererOf` (`ipc/federation-rpc/callers.ts`): over the network the transport-forced authenticated peer id, on this computer `self`. Test: `ipc/federation-rpc.votes.test.ts`.
- What a voter is shown: who asks, the tool, the team credential's name, the reason and everything that goes into the tool (`federation/shown-text.ts`). Inputs too long to read (over 8,000 characters) are refused before anybody is asked (`inputs_too_long`).
- Runtime test in `packages/gateway/src/security-invariants/i21-quorum.test.ts` — the `I21` describe block (a peer approving twice does not satisfy a 2-of-N quorum).

**Anti-pattern:** counting approvals by request count rather than distinct peer id; trusting a body-supplied responder id for quorum, from this computer's socket as little as from the network; treating a timeout or a partial set as approval.

**How to comply:** count distinct authenticated peers only; force the responder id from the authenticated session; fail closed on denial or timeout.

**Phase 12 Wave 5 (2026-12-21), `nimbus panic`:** panic and `team.revokePeer` change no quorum rule, but they remove the pairings quorum votes are authenticated over: a revoked peer's LAN session is cut at its next record (I56), so it can cast no further vote.
