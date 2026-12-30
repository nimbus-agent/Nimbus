# Phase 24 — Sovereign Trust Substrate

<a id="phase-21--sovereign-trust-substrate"></a>

<a id="phase-21-sovereign-trust-substrate"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 21)*

> **Sequencing (2026-06-17 overlay; superseded 2026-11-26: the phase number is the build order, see [Build order](../roadmap.md#build-order)):** **Track 3 — Research Horizon** (Phases 24–27, 29, 30 and 31). The North-Star "M-number" frontier; the full vision stays, but its cheap *primitives* are harvested into the spine early (egress ledger → S1; local sub-agent fleet → S2 — both done). Not a decade-out sequence: a frontier we mine. See [§ Phase 7+ Sequencing Spine](./historical-sequencing-spine.md#phase-7-sequencing-spine).

**Goal:** Ship the root of trust every downstream proof silently assumes. `M7`'s egress ledger, the EAF verifier, the Phase 11 bundle, and the Phases 25–27, 29 and 30 attestation surfaces all sign with a gateway key and stamp a timestamp — yet nothing today says how an auditor anchors that key offline, what the timestamp is worth against a same-UID attacker who can rewind the clock, or whether the local index a claim reasons over was complete. This phase supplies the missing halves: key transparency, verifiable time, index freshness, and proof ergonomics. **It ships before Phases 25–27, 29, 30 and 31 — their attestations are only as trustworthy as the key, clock, and index underneath them.**

> **Composes with `M7` + S — Standards/EAF + Phase 20:** Phase 24 makes `M7`'s "proof this agent touched only these hosts" rest on a key an auditor anchored out-of-band and a clock they can trust; EAF v0.2 gains a key-transparency-inclusion field and a time-anchor field. Phase 20's external append-only sink remains the single public-anchoring path (KT heads ride it).
>
> **Composes with Phase 6 / Phase 16:** the relay-free Noise channel + out-of-band peer pairing are how a box identity reaches a peer today; the KT log gossips identities over that same channel so a third gateway / auditor / insurer verifies a peer's key without a fresh pairing ceremony. Endpoint/measured-boot integrity is delivered in Phase 16 (hardware-vault home), not here.

## Dependencies

- Phase 4 BLAKE3 audit chain (the chain verifiable time folds into; `db/audit-chain.ts`)
- Phase 6 federation NaCl-box gateway identity + out-of-band peer pairing (`federation/federation-identity.ts`, `federation/peer-pairing.ts`)
- `I16` verify-every-boot pattern; `I12` Vault (rotation key material, never on disk in the clear)
- S — Standards track: EAF v0.1 + `eaf-verify` (the verifier this phase extends)

## Non-negotiable guardrails

- **No new trusted third party.** Key transparency is gossiped over the relay-free mesh; public-log anchoring is optional and additive (a witness, never a dependency). An air-gapped gateway still produces and verifies a complete attestation against its local mirror.
- **Fail-closed on trust ambiguity.** An attestation whose issuer key is absent/revoked in the verifier's KT view fails verification (never "warns"); a claim that cannot establish index freshness is emitted with explicit `freshness: unknown`, never silently treated as fresh.
- **Vault-only key material** (`I12`) — only public keys + signatures cross IPC / log / config boundaries.

## Wave 1 — Key Transparency (the root)

- [ ] **Append-only key-transparency log (`kt_log`)** — a BLAKE3-chained, append-only log of `(subject, pubkey, valid_from, valid_to, supersedes)` for gateway + operator identities, via a generic `computeChainRowHash(prevHash, fields[])` factored out of the audit-chain writer (audit chain and `kt_log` both call it — the chain *pattern* is reused, not the fixed audit tuple). Proposes invariant **`I22`** (KT append-only + monotone head; triple when wired).
- [ ] **Offline trust-anchor (`nimbus trust export/import-anchor`)** — the keystone: a signed, human-fingerprinted one-pager (pubkey + KT genesis + BIP39-style out-of-band phrase) that lets an auditor / insurer / peer establish trust in a gateway key over a side channel with **zero network round-trip**; thereafter every EAF artifact verifies offline. No cloud attestor can answer "how does an air-gapped auditor trust your key with no network at all" — they root in an online CA / OIDC handshake / transparency-log fetch.
- [ ] **Gossiped mesh mirror + split-view detection** — KT heads + inclusion proofs propagate over the relay-free Noise channel; a third gateway verifies a peer's current key + rotation lineage from its local mirror. Honest bound: split-view detection is **multi-peer-only**; a solo / air-gapped gateway gets monotone-head-only.
- [ ] **Rotation + revocation with cryptographic continuity (`I23`)** — the outgoing key signs its successor; a revoked key invalidates exactly its signing window (`supersedes` lineage). Recovery when an outgoing key is lost falls back to the out-of-band re-pairing flow (the downgrade seam is stated, not hidden). Proposes invariant **`I23`** (revocation-with-continuity).

## Wave 2 — Verifiable Time

- [ ] **Monotonic high-water-mark in the chain** — a Vault-persisted monotonic counter folded into each BLAKE3 link; `verifyAuditChain` rejects a non-advancing counter. The offline guarantee is stated precisely: it detects **chronological inversion relative to the last-written row**, not absolute wall-clock duration.
- [ ] **Optional roughtime anchor** — opt-in, additive trusted-timestamp anchor (carved out of the `M7` background-call quota like the existing user-initiated fetches); offline installs degrade to monotonic-only with a clearly-labeled attestation. Lease / quorum / standing-approval expiry **fail-closed** when the system-clock↔counter delta crosses a safety threshold.
- [ ] **`Date.now()` ban in security-decision paths** — a static lint (sibling to the structure-audit D-checks) forbidding wall-clock reads in a named allow-list (quorum / delegation / standing-approval / lease expiry). *(Verifiable time is shipped as substrate hardening + an EAF field, **not** a standalone invariant — `eaf-verify` already checks timestamp monotonicity and the Phase 21 lease design depends on a wall-clock `expires_at`, which this reconciles rather than forbids.)*

## Wave 3 — Freshness & Proof Ergonomics

- [ ] **Index freshness & completeness attestation** — a per-connector `synced_fraction` / staleness / `known_gaps` signal (with a per-connector-class definition: paginated REST cursor vs `[[filesystem.roots]]` walk). Every downstream provenance / oracle / "lie-detector" claim cites it; a claim that can't establish it emits `freshness: unknown`. Proposes the freshness-contract invariant (single `attachFreshness()` seam + a static rule that no export path bypasses it).
- [ ] **Index-at-rest tamper-evidence** — `nimbus index attest` produces a signed Merkle root over the index; `nimbus index verify` checks it; a mismatch sets the freshness contract to `tampered` (one detection, two outputs — single seam).
- [ ] **Roll-up verification (`eaf-verify`)** — human-legible aggregate verdicts over many receipts so a non-cryptographer auditor can triage volume; receipt expiry / revocation is surfaced. *(Sampled audit deferred to whichever phase first emits proof volume.)*

## Acceptance Criteria

- An auditor on an air-gapped machine imports a gateway's trust anchor over a side channel, then verifies an EAF artifact offline with `eaf-verify`, zero network round-trip; a tampered or revoked-key artifact fails closed.
- A same-UID clock rewind followed by an audit append fails `nimbus audit verify` (the monotonic counter breaks the chain); the offline guarantee is documented as inversion-detection, not absolute-time.
- `nimbus index attest` then a mutation of an index row sets the freshness contract to `tampered`; a claim built on a `tampered` / `unknown` connector is emitted with that contract, never as fresh.
- A key rotation carries a continuity proof and a revocation invalidates exactly the post-revocation window (pre-revocation artifacts still verify), proven by an enforcement test.
