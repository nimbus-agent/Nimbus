# S — Standards (cross-phase track, reference-impl only)

<a id="s--standards-cross-phase"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

A standing track that publishes the format specs Nimbus consumes anyway, as **reference implementations** other tools can read. Explicitly **not** an attempt to win an IETF / CNCF / NIST process — adversarial review of the "own a standard" framing made it clear that a small vendor cannot push a spec through a standards body without prior share, and that "if we publish it, they will come" is the standards graveyard. The track ships specs as a marketing artifact + a verifier CLI; whether they become de facto is determined downstream by adoption, not upstream by lobbying.

Three of the four original standardization candidates (LAIP, PAT, SCM) are demoted to internal formats — referenced by name in the relevant phase but not standardized. The fourth, EAF, survives because it has an existing constituency (security teams reviewing the user's deployment, per Phase 11) that no other party currently serves.

## EAF — Egress Attestation Format (anchor)

- [ ] **EAF v0.1 published** at `standards.nimbus-agent.dev/eaf/v0.1` (or the `nimbus-standards/` directory if `nimbus-agent.dev` doesn't yet host a standards subpath) — JSON Schema + narrative spec describing the egress-ledger record format, the BLAKE3 chain primitive, the signed-envelope envelope, and the verification semantics. License: Apache 2.0 so derivative implementations are unblocked.
- [ ] **`eaf-verify` CLI** — small standalone Bun (or Go for portability) binary that takes an EAF artifact + the issuer's public key and verifies: (a) chain integrity, (b) issuer signature on the envelope, (c) timestamp monotonicity, (d) every claimed egress event has a complete record (no `null` host fields). Distributed as a single binary so a security reviewer can drop it into their CI without installing Nimbus.
- [ ] **Reference fixtures** — committed under `docs/standards/eaf/fixtures/` — a golden valid artifact, a golden tampered artifact (chain break), a golden truncated artifact, a golden re-signed artifact (replayed envelope). Used as a conformance suite for any derivative implementation.
- [ ] **EAF in Phase 11** — every compliance bundle's egress-ledger section is an EAF v0.1 artifact (already noted in Phase 11). The Phase 11 bundle's `verify.sh` invokes `eaf-verify` against the included egress section.

## Demoted formats (referenced internally, not standardized)

- [ ] **LAIP (Local Agent Interop Protocol)** — internal wire format for Nimbus-to-Nimbus federation (Phase 6, Phase 16). To be documented as an internal spec — no such document exists yet. Not pursued as an external standard — bilateral protocol adoption requires industry incentive that doesn't exist.
- [ ] **PAT (Portable Agent Trace)** — internal format for the M3 replay trace (reasoning + evidence + decision path). Documented as part of the M3 substrate work. A planned cross-agent handoff exporter (`nimbus export-session`) would write PAT; importers in Claude Code / Cursor are demoted from "phase deliverable" to "demo + courtesy bridge if a third party wants to consume it." No bet on bilateral adoption.
- [ ] **SCM (Signed Connector Manifest)** — already implemented as the `I16` chain; the Phase 9.5 published manifest schema is its reference implementation. Documented as a section of the Phase 9.5 spec rather than a standalone RFC.

## Acceptance Criteria (track-level, not gated by a single phase)

- EAF v0.1 + its verifier CLI + its conformance fixtures are published and reachable from `docs/standards/eaf/`.
- Phase 11 bundles include EAF artifacts that the `eaf-verify` binary validates offline against the published Nimbus issuer pubkey.
- At least one third party (an auditor, a security consultancy, or another local-first agent vendor) has run `eaf-verify` against a Nimbus-produced artifact and provided feedback — even rejecting feedback counts; the existence of an outside reader proves the artifact has crossed a credibility threshold.
- The PAT and LAIP internal specs are documented enough that a future contributor can implement against them; SCM's reference implementation matches the Phase 9.5 manifest schema 1:1.
