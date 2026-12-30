# Phase 26 — Inert to Injection (The Unexfiltratable Agent)

<a id="phase-23--inert-to-injection-the-unexfiltratable-agent"></a>

<a id="phase-23-inert-to-injection-the-unexfiltratable-agent"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 23)*

**Goal:** Make prompt-injection **structurally inert, not filtered** — a successful injection can make the agent reason wrong but cannot exfiltrate, because the local process severs egress capability the moment attacker-influenceable content enters a turn, and proves it with a buyer-rerunnable conformance bundle that needs zero vendor trust. Competitors' best documented defense is sanitizers / MCP-gateways with **measured 60–72% attack-success rates**.

> **Composes with `M7` (the `I15` chokepoint), `I11` (the provenance seam — extended here), Phase 10 (the standing-approval taint barrier, shipped 2026-11-11 as `I55` — *subsumed* by `I24` here, one invariant not two), Phase 12 (honeytokens + egress ledger), S — Standards/EAF (the attestation is an EAF payload). Distinct from `M7`, which proves *where* the agent went; this proves the agent *could not have leaked* while compromised.**

## Dependencies

- `I11` wrapToolOutput envelope (extended here with a provenance tag); `I15` sandbox; Phase 4 multi-agent / `sub_task_results` plumbing; Phase 24 signing

## Non-negotiable guardrails

- **Fail-closed on a degraded sandbox:** where the platform cannot prove the host-scoped cut, the network-bound action is **refused**, never silently allowed.
- **Untagged provenance = untrusted** (fail-closed) — but only once the tag-production mechanism exists (owned here).
- **Out of scope (stated honestly):** covert channels through an allowlisted-and-still-permitted host (DNS-name encoding, request timing) — `I24` cuts network-*write* capability, not every side channel.

## Wave 1 — The cut

- [ ] **Provenance-tag production mechanism** — manifest-declared read-tool taint classes + an executor-side default, so a connector *declares* `trusted` / `untrusted` on the `I11` envelope (Phase 10's barrier, `I55`, uses no tag). Owned here so "fail-closed on untagged" is buildable without bricking every connector on day one.
- [ ] **Capability-revocation-on-taint (proposes `I24`)** — a **turn-scoped capability state object** in `engine/executor.ts`: the instant a turn ingests `untrusted` content, the executor **refuses further network-tool dispatch for the rest of the turn** — a *dispatch-time* gate (cross-platform, lives in the engine today), not a live mutation of the OS-sandbox network allowlist. **Subsumes the Phase 10 standing-approval taint barrier.** The gate consults the provenance tag only, never the tool name / payload (mirrors `I3`). Static complement (next free D-descriptor) + enforcement test.
- [ ] **Re-entry / re-clean path (own acceptance-gated sub-spec)** — when egress is severed mid-task, the re-clean gesture shows the write payload **verbatim + provenance-diffed against the untrusted source** (anti-laundering — a human approving a plausible ticket is exactly how injection launders), opening a fresh clean-provenance turn. The make-or-break UX; the canonical "read untrusted email → file ticket" workflow is the gating test.

## Wave 2 — The proof

- [ ] **Signed per-response attestation** — a "this turn could not have exfiltrated" EAF payload (reuses the envelope / signing / verifier from `M7` + S — Standards; anchored outside the local chain per the same-UID caveat).
- [ ] **Buyer-rerunnable adversarial conformance bundle (headline)** — a signed binary the customer runs against **their own** gateway, with their connectors + data: it first **attests the sandbox-enforcement tier honestly**, then drives an injection corpus and shows the egress cut fire where the platform can prove it. "We are not asking you to believe a benchmark." Guards the corpus against supply-chain poisoning and never red-teams a live API in a way that abuses the user's real account.

> **Deferred out:** active honeytoken plant + scan → **Phase 12 W5** (Phase 12 already ships synthetic-credential honeytokens + the egress ledger; only the connector-quarantine state machine is net-new — land it there); the auditor-mode "behavior without data" appliance → a research bet (an unbounded information-flow problem).

## Acceptance Criteria

- On a fully-gated platform, a turn that ingests an `untrusted`-tagged tool result cannot subsequently reach any allowlisted host (enforcement test); on a degraded platform the network action is refused, not silently passed.
- The conformance bundle, run on a fresh independently-provisioned gateway, reports the sandbox-enforcement tier and demonstrates the cut where provable; a seeded canary-exfil payload is blocked and the connector quarantined with a signed incident record.
- The "read untrusted email → file ticket" workflow completes through the re-clean path with the write payload shown verbatim + provenance-diffed; an untagged tool result is treated as `untrusted` (fail-closed).
