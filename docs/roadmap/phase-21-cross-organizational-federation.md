# Phase 21 — Cross-Organizational Federation (The Global Mesh)

<a id="phase-15--cross-organizational-federation-the-global-mesh"></a>

<a id="phase-15-cross-organizational-federation-the-global-mesh"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 15)*

**Goal:** Extend Nimbus's federation primitive across organisational boundaries — vendors, partner companies, contractors — without surrendering local sovereignty and without a central broker.

> **Composes with Phase 6 (Team):** Phase 21 reuses Phase 6's Noise federation channel (`I56`) and namespace primitive; the new contribution is a **lease envelope** that wraps a Phase 6 namespace with cryptographic time-bound + scope + revocation semantics. Phase 6 is intra-org; Phase 21 is the inter-org case.

## Dependencies

- Phase 6 Nimbus-to-Nimbus federation (Noise channel, `I56`, scoped namespaces, RBAC enforcement at the federation protocol layer)
- Phase 20 audit log shipping (enterprise leases must produce shippable audit trails per lease)
- Phase 16 Decentralized Identifiers (DIDs are the natural identity primitive for cross-org peer authentication; not strictly required but recommended)

## Core — B2B Index Leasing

- [ ] **Lease envelope protocol** — cryptographically signed wrapper around a Phase 6 namespace export that adds: scope (item types, services), expiry (wall-clock + max-age), revocation key, lessee identity (DID or X.509). Wire format extends the existing Noise record framing; reuses the federation channel.
- [ ] **Lease issuance + signing** — `nimbus lease issue --namespace <name> --to <peer> --scope <filter> --expires <duration>`; issuer signs with their X25519 (or DID-backed) key; recipient verifies signature before the leased namespace becomes queryable on their machine.
- [ ] **Lease revocation** — `nimbus lease revoke <lease-id>` flips a revocation bit broadcast over the same federation channel; lessee's Gateway purges leased rows from its local index on receipt; revocation is signed and audit-logged.
- [ ] **Lease audit trail** — every issue, query, and revocation appended to the BLAKE3-chained audit log on both sides; in enterprise deployments, the audit ships via the Phase 20 audit-log shipping pipeline so legal can verify lease compliance independently.
- [ ] **`nimbus lease list / show`** — local CLI surface; shows leases issued, leases received, expiry / revocation state.

## Acceptance Criteria

- A lease issued from org A to a contractor at org B is queryable on the contractor's machine within one federation sync cycle; the lease envelope verifies against org A's published key before any leased row is written locally.
- A revocation issued from org A purges all leased rows on org B's machine within one sync cycle; a subsequent query for any leased item returns empty; revocation appears in both audit logs with matching signatures.
- A lease that expires (wall-clock past `expires_at`) is treated as revoked on both sides without an explicit revocation event; expiry is enforced locally without a central broker.
- Privacy contract: a leased namespace is strictly a Phase 6 namespace-export; no data outside the lease scope is ever queryable by the lessee; verified by an integration test that issues a narrow lease and asserts the lessee's `index.query` calls outside scope return empty.
