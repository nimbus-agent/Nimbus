# Phase 29 — Confidential Mesh Compute

<a id="phase-25--confidential-mesh-compute"></a>

<a id="phase-25-confidential-mesh-compute"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 25)*

**Goal:** Cross-org learning where there is **no operator who could see member data** — because there is no operator. The substrate that finally realizes North-Star **`M4`**. A cloud benchmarker that can tell you "47 orgs had this" *is* the operator that saw 47 orgs' incidents; Nimbus answers over the relay-free mesh carrying only sketches and aggregates, never bodies.

> **Composes with `M4` (its delivery home), `M2` (cross-org preventive ops), `I21` (DISTINCT-peer counting), `I17` (the leak-proof discipline — this is *stricter*, see below), Phase 21 (the cross-org lease envelope), Phase 24 (the eventual Sybil-resistance root), `M7` (each round attestable as relay-free).**

## Dependencies

- Phase 6 federation (Noise channel, `I56`); `I20` / `I21` identity-valid + DISTINCT-peer quorum
- Phase 24 key-transparency (the eventual Sybil root) — but the security-critical floor **also stands on the shipped `I18` + Phase 6 peer-pairing** so it does not hard-depend on a later phase

## Non-negotiable guardrails

- **Opt-in at the team / org level via `nimbus.policy.toml`, off by default, never per-engineer** (per `M4`).
- **Body-free by construction** — frames carry only fixed-width sketch / secret-share / PSI-token / DP-scalar shapes, with a **size + structure bound** (not just a "no body field" name-check, so a compressed body can't ride inside an opaque blob). Note this is **stricter than `I17`**, whose query gate deliberately shares a 280-char snippet under consent — *not* an extension of it.

## Wave 1 — Sketch tier (ships first; herd immunity)

- [ ] **Federated incident-pattern Bloom/MinHash mesh** — `nimbus mesh seen <fingerprint>`: "has anyone seen this change-fingerprint / incident-signature?", carrying only sketches. **Surveillance-free herd immunity** (extends `M2`): "this fingerprint preceded outages at 47 *distinct* peers (real `I21` count), pattern only — never a single peer's incident." Honest threat model: MinHash leaks similarity by design, so the claim is bounded ("reveals no more than declared similarity to a probe a peer already holds; no literal path / identifier string") and a **probe-budget per asking peer** prevents sweeping the fingerprint space (the membership-oracle hole — and this is the tier that ships first).
- [ ] **Body-free frame invariant** — every mesh-compute frame routes through one `federation/mesh-compute-gate.ts`; proposes the invariant + a static complement.

## Wave 2 — Secure aggregation (research deliverable)

- [ ] **Additive-secret-sharing reference round** — a single protocol-level deliverable (small-N reference round + a published threat model) under **experimental-exit criteria, not phase-completion criteria**. DP budget is tracked at a **per-box global ceiling** (composition across overlapping cohorts, not per-cohort); the k-anonymity floor states its honest-but-curious assumption (it collapses under k-1 colluding members). *(PSI, the k-anon DORA benchmark CLI, and the DP model-routing commons are cut as me-too / lowest-confidence; MTTR-as-aggregate survives only as an example inside the DP item.)*

## Wave 3 — Trust floor

- [ ] **Sybil-resistant admission + Byzantine-robust aggregation** — a contribution is admitted only from an attested identity (`I18` + peer-pairing now; a KT-inclusion proof once Phase 24 lands); rounds use robust estimators (trimmed mean / coordinate-wise median) + share-consistency checks bounding any single peer's influence; a deny / abort / malformed share fails the whole round (reuses `I21` fail-closed). Cross-peer round integrity rests on the per-box Phase 20 external-sink push (a same-UID peer can truncate its own view).

## Acceptance Criteria

- A peer queries `nimbus mesh seen <fingerprint>` and learns a DISTINCT-peer match count with no item body, query string, or peer identity disclosed; a peer exceeding its probe budget is throttled; a frame carrying a body field is rejected at the federation boundary.
- An injected poisoning peer cannot move a released aggregate beyond the proven influence bound and a single abort fails the round; a contribution from an unattested / Sybil key is dropped and audit-logged.
