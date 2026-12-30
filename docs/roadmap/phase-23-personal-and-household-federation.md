# Phase 23 — Personal & Household Federation

<a id="phase-20--personal--household-federation"></a>

<a id="phase-20-personal-household-federation"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 20)*

**Goal:** Extend the Phase 6 federation primitive to consumer/household use cases that have **no cloud-vendor equivalent** — a personal CRM no third party ever sees, family/couples shared agents for joint logistics, and friend-group coordination — without compromising the local-first, no-relay, HITL-gated architecture.

> **Relocated from Phase 6** per guiding-principle #7 (Nimbus is built for professionals; consumer-oriented affordances are out of scope for the professional phases). These modes build **for free** on the Phase 6 Slice 1 federation core — no new infrastructure, only narrower namespace shapes and a different audience. Sequenced this late deliberately: the professional team-federation surface (Phase 6) must prove out first. A *professional* form of the narrowest-export-shape privacy proof stays in Phase 6 Slice 1; the family-namespace variant lives here.

## Dependencies

- Phase 6 Slice 1 — Federation Core (E2EE peer pairing, scoped namespaces, the consent-scoped federated query primitive, audit integration)
- Phase 6 federation protocol-layer RBAC + the narrowest-export-shape privacy contract (professional form)

## Wave 0 — Personal Data Sources *(read-only ingestion; prerequisite for the federation modes below)*

Phase 23 federates household data but assumes it is *already indexed* — yet nothing ingests it today. This wave builds the personal data-source connectors that *feed* the household federation. This is the data class where local-first is a genuine moat: no one pastes their bank login or health history into a cloud AI, but a machine-local index that never leaves the device is exactly the trust model that fits. All Wave 0 sources are read-only and default to **non-federatable**.

- [ ] **Finance** — Plaid / SimpleFIN aggregator; read-only `account` + `transaction` item types; local-only, never exposed through a household namespace unless explicitly added to its shape.
- [ ] **Health & wearables** — Apple Health export / Google Fit / Oura / Whoop; `health_metric` item type.
- [ ] **Home** — Home Assistant; `home_device` + `home_event` item types.
- [ ] **Media / memories** — Plex / Jellyfin / local photo library (`media_item`); composes with the Google Photos import below.
- [ ] **Import photos I pick (Google Photos Picker API)** — replaces the removed `google_photos` connector with something smaller. Each import, the owner opens a Google page and picks the items; Nimbus indexes only those. It cannot browse or search the library, there is no background sync, and later changes or deletions in Google Photos are not seen. Download links last about an hour and need the owner's token, so whatever is kept must be fetched during the import. It needs its own consent (`photospicker.mediaitems.readonly`).
- [ ] **Wave-0 privacy default** — Wave 0 sources are non-federatable by default; a `health_metric` / `transaction` / `home_event` is exposable through a household namespace only when explicitly declared in that namespace shape. Extends the narrowest-export-shape contract (household variant) below.

## Wave 1 — Personal & Household Federation

The federation primitive is intentionally general — once two Gateways can share a scoped namespace, the same mesh primitive serves use cases that cloud agents cannot legally or commercially handle.

- [ ] **Personal CRM** — a `person` table extension + `interaction` item type that indexes a user's relational history from already-indexed connectors: email threads (Gmail / Outlook), calendar attendees, Slack DMs + tagged channels, LinkedIn export (manual import), GitHub mentions. New built-in agent `nimbus contacts` answers "tell me about the last time I talked to Sara before our call," "who at Acme did I meet at the conference last year," "draft a follow-up to the people I had coffee with this week." Read-only; data never leaves the machine.
- [ ] **Family / couples mode** — a `family` namespace shape with two-to-six paired Gateways; shared item types limited to a conservative set (`event` from Calendar, structured `shopping_list` items, joint `expense` rows, custody/handover scheduling). HITL on every cross-device write. A contract test asserts no `email`, `pull_request`, `incident`, or work-item types are exposable through the family shape.
- [ ] **Friend-group mode** — same federation primitive as family mode, scoped to long-tail use cases with no cohesive home today: D&D campaign trackers, fantasy-league rosters, "who's free this weekend" coordination without surrendering full calendar visibility, group-photo sharing without a cloud upload.
- [ ] **Group-namespace policy fragments** — `[group.<name>].include_types = [...]` + `[group.<name>].exclude_services = [...]` enforced at the federation protocol layer; per-namespace HITL policy fragments live alongside `nimbus.policy.toml` so a family namespace can carry stricter rules than a work namespace on the same Gateway.
- [ ] **Privacy contract — narrowest-export-shape proof (household variant)** — for every group/family namespace shape, the test asserts the federation protocol cannot expose any item type or `raw_meta` field not declared in the namespace shape. Verified by attempting a federated query for a non-included type and asserting empty result + audit log entry recording the rejected query.

## Acceptance Criteria

- Two paired personal Gateways share a `family` namespace; a contract test asserts no `email`, `pull_request`, `incident`, or work-item type is exposable through the family shape.
- `nimbus contacts` answers a relational-history query entirely from the local index with no outbound call.
- A federated query for a non-included type against a group namespace returns an empty result plus an audit-log entry recording the rejected query.

---

> **Phases 24–27, 29, 30 and 31 (formerly Phases 21–27) — the Sovereign-Proof arc.** Seven phases that promote the local-first thesis from a *property* into a *product*: a root of trust (24), then verifiable negatives (25), structural injection-inertness (26), counterfactual/provenance cognition (27), surveillance-free collective intelligence (29), provable governance (30), and accountable always-on autonomy (31). Sequenced so **24 ships first** — every downstream attestation roots its key, clock, and index there. The competitive thesis: cloud agents share one architecture (private data + untrusted content + a live egress vector in a multi-tenant process behind a vendor-controlled API), and that architecture makes each of these categories structurally impossible for them. None of these phases bump the *wired* invariant count (`I1`–`I61` as of 2026-11-26) or North-Star count until their triples land; the new invariants (written in 2026-06 as `I22`–`I24`, numbers since taken by wired invariants; each takes the next free number above `I61` when it lands) and pillars (`M9`–`M12`) are **planned**, recorded here and wired with their phase per the triple rule. **Suggested build order:** 24 (root of trust) → 26 (the taint cut — which also lands the per-connector provenance-tag mechanism Phases 10/27/31 all depend on) → 25, then 27/29/30/31; all seven are listed as planned, but the build is staged behind 24 + 26 rather than committed as one push.
