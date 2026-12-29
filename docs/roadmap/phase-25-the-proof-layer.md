# Phase 25 — The Proof Layer (Verifiable Negatives)

<a id="phase-22--the-proof-layer-verifiable-negatives"></a>

<a id="phase-22-the-proof-layer-verifiable-negatives"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 22)*

> **Research Horizon — primitive harvested (2026-06-17 overlay):** the always-on egress ledger + `nimbus prove` read-surface land early in **Track 1 / S1** (sourced from Phase 12 + Phase 8 W6). What stays here: portable, offline-checkable **per-answer** EAF receipts. See [§ Phase 7+ Sequencing Spine](./historical-sequencing-spine.md#phase-7-sequencing-spine).

**Goal:** Promote EAF from a Phase 11 bundle artifact to a **per-answer live primitive** — portable, offline-checkable receipts that prove *what did not happen*. Anchors North-Star **`M9` (Verifiable Negatives)**. A relay vendor *is* the egress and *is* the data sink, so it can only assert non-egress / non-disclosure in a PDF; only a local-first, no-relay, `I15`-sandboxed, HITL-gated gateway can mint a credible negative.

> **Composes with Phase 24 (every receipt roots its key + clock there — hard blocker), `M7` (the egress negative is `M7` presented), S — Standards/EAF (receipts are EAF payload types verified by the same `eaf-verify` binary — hard blocker), `I17` (the non-disclosure receipt), Phase 11 (the deletion plan becomes a signed proof).**

## Dependencies

- **Phase 24 substrate (hard blocker)** + **EAF v0.1 + `eaf-verify` (hard blocker)**
- `I17` query gate (non-disclosure receipt); the `I15` egress chokepoint (proof-of-silence)

## Wave 1 — Receipts on already-shipped primitives

- [ ] **Notarized Non-Disclosure Receipt (headline)** — the answering peer hands the asker a portable, offline-verifiable proof that a federated query disclosed nothing beyond the declared `I17` shape. The one artifact a relay architecture *structurally cannot* produce (there is no relay that could have seen the bodies). **Bound to the query nonce / session** over the Noise channel so it cannot be detached and replayed to vouch for a later leaky query.
- [ ] **Counterfactual Consent Receipt** — proof of an irreversible action the agent was about to take but didn't, backed by the gate's `hitlStatus` (`I4`) + the frozen `action.type` + a declared blast radius. *(The `M3`-trace-enriched version is stretch — `M3`'s reasoning trace is unbuilt substrate.)*

## Wave 2 — Receipts needing new instrumentation

- [ ] **Egress-event instrumentation (prerequisite, net-new work)** — instrument the `I15` sandbox to emit per-query host-connect events. Cross-platform reality: macOS enforces ports only, since SBPL cannot name a host, so per-host filtering there is a later project; per-host gating is degraded on Windows (AppContainer `internetClient` is all-or-nothing; per-host filtering would need WFP callout drivers — kernel-mode signing, Windows hardware program enrollment — deferred to a tracked follow-up; the native `nimbus-sandbox-helper.exe` spawn path itself, not FFI, is the shipped mechanism) and helper-dependent on Linux — so any receipt **fails closed to `indeterminate`** where the chokepoint cannot attribute.
- [ ] **Proof-of-Silence receipt (`nimbus prove --receipt`)** — a **new subcommand in the existing `nimbus prove` namespace** (the interactive before/after egress display shipped in S1; this adds the durable signed artifact; `--receipt` already signs the ledger window, a zero one included, without the connect()-level count or `local_rows_read`) emitting `outbound_egress_events: 0` (connect()-level, **not** packet-level), `local_rows_read: N`, verifiable offline. Emits `indeterminate` (never a green zero) on a degraded platform; the acceptance corpus pins a fully-gated platform. Proposes the invariant: the negative is computed only from the chokepoint, never connector self-report, in a leak-proof receipt shape.
- [ ] **Provable Forgetting** — a signed deletion certificate proving a datum is gone **and** (citing the `M7` ledger for its lifetime) was never replicated; the non-replication leg emits `unprovable-before-T` if the datum predates ledger genesis or arrived via the non-`I15` filesystem path.
- [ ] **Receipt metadata hygiene** — bucket counts (`rows read: 10–50`), add issuance jitter, and rate/granularity-bound the publishable set (mirrors `I17` returning ranks, not raw scores) so the receipt itself is not a side-channel.

> **Cut / folded (per stress-test):** the Provable Air-Gap Beacon → an `M7`-export flag (`nimbus egress --beacon`), it is the empty-egress special case of the same scheduled export; the TEE-attested LLM-hop receipt → a stated non-goal ("we do not attest off-box hops; the canonical path is zero off-box hops via the router air-gap"), a hardware-vendor trust root contradicts the thesis. zk-EAF → a research note (one-fixture prototype at most).

## Acceptance Criteria

- A federated query returns under the `I17` shape; the asker receives a Non-Disclosure receipt that `eaf-verify` validates offline against the answerer's Phase-24-anchored key; a replayed receipt from a prior query fails verification.
- On a fully-gated platform, `nimbus prove --receipt` over a local-only query emits a signed `outbound_egress_events: 0` artifact verifiable offline; on a degraded platform the same query emits `indeterminate`, never a false zero.
- A `nimbus dsr` deletion executed with `--execute` yields a deletion certificate whose non-replication leg reads `unprovable-before-T` for data older than the egress-ledger genesis.
