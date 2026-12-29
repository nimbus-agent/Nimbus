# Phase 30 — Provable Governance

<a id="phase-26--provable-governance"></a>

<a id="phase-26-provable-governance"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 26)*

**Goal:** Turn governance from advisory middleware into **structural, attestable law** — policy compiled *into* the same gate that backs `I2`, with an offline-verifiable proof that the running gate-set equals the signed policy. Anchors **`M12` (Provable Governance)**. Cloud "guardrails" are server-side filters an admin configures away; the gate is the only place actions execute, so compiled policy is unbypassable and the boot attestation is checkable with no vendor trust.

> **Composes with Phase 6 org-policy + Phase 20 policy-as-code (adds the enforcement attestation neither has), Phase 19 (generalizes + *subsumes* the skill-pack "cannot loosen HITL" rule — load-time → boot-attested), `I20` / `I21` (quorum), Phase 21 (leases), Phase 17 (rollback), Phase 24 (anchoring).**

## Non-negotiable guardrails

- **Break-glass can suspend a policy-added class only — never an `I2` frozen-set member, never the irreversible boundary**; rate-ceilinged.
- **Drift / attestation evidence anchored outside the local chain** (same-UID truncation), else it proves nothing against a post-RCE adversary.

## Wave 1 — Compiled gate + attestation

- [ ] **Signed `nimbus.governance.toml` → compiled gate (proposes the policy-boot-attestation invariant)** — the signed policy compiles at boot into additional HITL classes / quorum thresholds / reversibility floors enforced by the same `gate()` as `I2` / `I3` / `I4`; the compiler is **loosening-incapable** (may only add to the effective set / raise thresholds; rejects any attempt to remove from the frozen `HITL_REQUIRED` set). Generalizes and subsumes the Phase 19 skill-pack rule (the load-time check becomes its fast-fail). A boot attestation binds `BLAKE3(compiled gate-set) == BLAKE3(signed policy)`, verifiable offline. On a single-user install with no signed external policy it attests against the baked-in frozen set (a tamper-evidence check, not an authority check).
- [ ] **Dry-run simulator + break-glass** — `nimbus policy simulate` shows what a policy would block before it goes live (the gate is unbypassable, so a misconfigured policy could brick an on-call engineer); the mandatory break-glass escape suspends a single policy-added class for one incident, witnessed by quorum. (`nimbus policy explain` is folded into this UX, not a separate command — it duplicates Phase 19's `nimbus config explain`.)
- [ ] **Drift Sentinel** — a low-frequency loop re-emits the boot attestation and fails the affected capability **closed** on any divergence between the running gate-set and the certified policy, writing a `governance_drift` entry (anchored externally).

## Wave 2 — Bounded autonomy primitives

- [ ] **Witnessed quorum without a server** — true M-of-N threshold signatures over the action payload (extends `I20` / `I21` from counting to crypto proof; a trusted-dealer bootstrap ships, DKG is stretch); fail-closed on an under-threshold / duplicate-signer proof.
- [ ] **Capability leases + egress-budgeted autonomy** — time-boxed, revocable, signed grants of what the agent may *do*, and a spendable network-calls envelope decremented **at the `I15` boundary** (extends `I15` / static D10, fail-closed mid-action, checked immediately before the connector call); reuses the Phase 10 standing-approval storage (one grant system, not two).
- [ ] **Reversibility insurance** — pre-commit undo snapshots + a **provable** undo-coverage-% computed from per-connector inverse-op availability; writes with no inverse (`email.send`, `repo.push`, `pipeline.trigger`) are **0% = irreversible by construction** and never asserted reversible (per Phase 17's "never claim reversible it can't prove").

## Acceptance Criteria

- An org ships a signed `nimbus.governance.toml`; on boot the gateway compiles it into the gate and emits an attestation an auditor verifies offline that the running gate-set == the policy hash; a policy attempting to remove a frozen-set member is rejected at compile.
- An irreversible action gated by M-of-N quorum unlocks only when a valid threshold signature verifies; an under-threshold / duplicate-signer proof fails closed; break-glass cannot touch a frozen-set member.
- An autonomous task's egress budget is decremented at the `I15` boundary and refuses the over-budget call fail-closed; a write with no connector inverse is classified irreversible (0% coverage).
