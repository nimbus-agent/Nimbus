# Phase 27 — Agent Archaeology

<a id="phase-24--agent-archaeology"></a>

<a id="phase-24-agent-archaeology"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 24)*

**Goal:** Put the past and the present in one process — replay the agent's reasoning *as of* any timestamp, re-litigate the incident corpus against today's code, and bind every asserted fact to a signed, replayable derivation. Anchors **`M10` (Causal Twin)** + **`M11` (Provenance-Bound Cognition)**.

> **Composes with `M8` (`item_history` state), `M5` (the static causal floor — the overlap is acknowledged, not re-minted), `M3` (the reasoning / evidence trace), `M1` (living memory), Phase 17 (the blast-radius engine), Phase 13 (calibration), Phase 11 (Article-22).**

## Dependencies

- **`M8` `item_history` (hard prerequisite)** — the `--at` point-in-time recall must exist first (Phase 10 ships the flag; this phase standardizes on `--at` and keeps `--as-of` as a back-compat alias) *(shipped: the table and the flag landed in Phase 10 IC1 ✅ 2026-11-12 as allowlisted state-change rows with `[index] history_retention_days`, not as the per-write snapshot the M8 row describes; this phase builds on that table)*
- `M3` reasoning / evidence trace; Phase 3 dependency graph; Phase 24 signing (federated leaves)

## Wave 1 — Reasoning replay

- [ ] **`nimbus ask --at <t>`** (alias `--as-of`) — replays the agent's **decision + evidence-leaf set** against the `item_history` view at `t`, with a "what I knew then vs now" split. **Determinism is scoped to the decision + retrieved rows + recorded tool I/O** — any LLM-re-invoking step is labeled `modeled, not replayed` (LLM output is not byte-deterministic; this also corrects the existing roadmap's unqualified "reconstructs deterministically"). A recorded model no longer loadable → `model-substituted, not faithful`. The replay executor is **egress-incapable**: a replay path that attempts a connector call aborts fail-closed at `gate()`.

## Wave 2 — The counterfactual court (anchor demo)

- [ ] **Merge-time extinction ledger** — a standing watcher re-runs the historical incident corpus against today's code via the `M5` static simulator on every merge and posts mechanical verdicts: *"incident class X is now extinct — PR #4412 removed the null path; class Y would still page."* **Incremental** (re-litigates only classes whose causal path touches the merged diff; a corpus / time ceiling lives in `[archaeology]`). An `extinct` verdict carries **coverage / blind-spots** ("extinct within statically-reachable paths; N dynamic paths unanalyzed") — a false extinction is dangerous, so it bears an asymmetric honesty bar. Feeds `M2`'s "incidents prevented" with a real signal. Verdicts are `I11`-untrusted / advisory and can never satisfy a standing rule (the taint barrier already covers replay output).

## Wave 3 — Provenance-bound cognition (`M11`)

- [ ] **Per-claim evidence DAG** — every asserted fact in an admissible artifact ships a content-addressed, replayable evidence DAG, **default-collapsed and lazily computed** (ordinary answers untaxed). Per-leaf signing is **federated-only** (intra-box leaves are covered by the BLAKE3 chain; cross-gateway leaves carry the originating gateway's `I16` signature). A claim with no retrieved leaf is emitted `ungrounded` and is **structurally barred from carrying a signature** (proposes the evidence-DAG invariant). Exported DAGs pass an `I17`-style leak-proof shape (ranks / hashes / declared shape, not bodies / raw row IDs unless grant-scoped).
- [ ] **Erasure reconciliation** — the append-only DAG / memory vs GDPR erasure (Phase 11 Article-17) is reconciled via tombstone-with-proof / salted hashes / chain-segment rotation; evidence leaves eligible for admissible artifacts pin against the `M8` prune via `[archaeology].evidence_pin_retention_days`.

> **Deferred out:** HITL-dialog enrichment / surprise-detection → **Phase 17** (keep only "render blast-radius inside `gate()` for all gated actions", reuse Phase 17's engine); the learned dynamics twin → a research flag (needs a metric / trace TSDB the item-shaped index lacks; gated on a go/no-go Brier-score floor); chained agent memory → **Phase 10** episodic-memory hardening; the legally-admissible decision record → a one-line cross-reference from Phase 11 Article-22 to the evidence-DAG invariant.

## Acceptance Criteria

- `nimbus ask --at <t> "<incident question>"` reconstructs the decision + evidence-leaf set against the `item_history` view at `t`; LLM-re-invoking steps are labeled `modeled`; a replay that attempts a write aborts fail-closed.
- A seeded merge that removes a null path flips the matching incident class to `extinct` with the citing PR and a stated coverage caveat; a distant change that silently revives a path does **not** produce a false `extinct`.
- A `nimbus dsr` / Article-22 artifact carries a per-claim evidence DAG whose leaves verify offline; an `ungrounded` claim cannot be signed; an exported DAG carries no item body or raw row ID outside its declared shape.
