# Phase 16 — Sovereign Mesh

<a id="phase-11--sovereign-mesh"></a>

<a id="phase-11-sovereign-mesh"></a>

<a id="phase-15--sovereign-mesh"></a>

<a id="phase-15-sovereign-mesh"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 15 until 2026-11-30, and Phase 11 before 2026-11-26)*

**Goal:** Extend Nimbus beyond the single machine — across the user's own devices, between trusted people, and into the physical world — without any relay server or trusted third party.

**Note on the Digital Executor:** The dead man's switch and Shamir's Secret Sharing items address a real use case: secure handover of credentials and cryptographic keys to trusted people upon death or extended incapacitation. They are included because they are a natural extension of the local sovereignty model — if Nimbus holds the keys to your digital life, it should have a principled way to hand them to the people you designate. They are not a novelty feature; they are the logical conclusion of the "no cloud, no intermediary" architecture applied to the hardest edge case.

## Dependencies

- Phase 4 tamper-evident audit log and data export/import
- Phase 6 federation protocol (Nimbus-to-Nimbus channel is the mesh primitive)
- Phase 10 standing approvals (mobile HITL approvals are a standing-approval variant)

## Cross-Device Sync

- [ ] **P2P index sync** — encrypted index sync between a user's own machines; BLAKE3-keyed protocol; vector-clock conflict resolution; no third party
- [ ] **Selective sync** — user controls which `item` types and services sync to which device; configuration stored in the Vault per profile
- [ ] **Sync conflict resolution UI** — diverged devices surface conflict in the dashboard with diff view; user resolves manually or accepts one side
- [ ] **Geofenced context switching** — Phase 3.5 configuration profiles extended with a "trusted-network" gate; sensitive index namespaces auto-disable sync (and optionally lock the Vault) when the device connects to an untrusted / public Wi-Fi BSSID; configuration is local-only, no cloud involved
- [ ] **Mesh backup sharding** — encrypted shards of the index + Vault are distributed across the user's trusted devices using erasure coding over the Phase 6 federation channel; recovery from any M-of-N shards; reuses the Digital Executor's Shamir cryptographic shape applied to live backup instead of inheritance; eliminates the need for cloud backup while preserving durability

## Mobile Companion

- [ ] **iOS app** — connects to home Gateway over E2EE LAN or WireGuard tunnel; no cloud relay; natural language queries, HITL approval queue, watcher notifications, read-only connector status
- [ ] **Android app** — same feature set as iOS
- [ ] **Push notifications** — via local push (LAN) or WireGuard; no third-party push service required; opt-in to cloud push (APNs/FCM) for out-of-LAN reachability
- [ ] **Biometric HITL** — use the Mobile Companion as the primary HITL gate; approvals cryptographically signed with a device key and authorized via FaceID/TouchID for a superior security/UX balance
- [ ] **Mobile HITL signature** — approvals cryptographically signed with a device key stored in the phone's secure enclave (also the later answer for Phase 17's *Approve-from-push*, closed 2026-11-24 on its CLI door: approving a pushed incident remediation from the phone)

## Physical Sovereignty

- [ ] **Hardware vault integration** — YubiKey and Ledger as a second factor; FIDO2/WebAuthn locally; unlock requires physical device presence
- [ ] **Hardware audit-log signing** — support for Nitrokey or OpenPGP cards to cryptographically sign the BLAKE3 audit chain, making it physically tamper-proof
- [ ] **Air-gapped secret management** — credentials for sensitive connectors stored exclusively on a hardware key; Gateway requests them via USB/NFC at sync time; never written to disk even temporarily
- [ ] **Decentralized Identifiers (DIDs)** — self-sovereign DIDs for Nimbus-to-Nimbus authentication; DID document stored locally; no central registry required

## Digital Executor

- [ ] **Dead man's switch** — configures cryptographic keys and documents to be handed over to named recipients if Gateway is inactive for a configurable period
- [ ] **Threshold secret sharing** — executor payload split using Shamir's Secret Sharing across N trusted recipients; any M-of-N can reconstruct; no single recipient can access it alone. Extends to runtime privileged credentials (production secrets, root tokens) so no single engineer or compromised machine can unilaterally access critical credentials — same Shamir primitive applied to live credentials instead of inheritance payload
- [ ] **Executor audit trail** — every check-in, near-trigger, and handover event logged in the tamper-evident audit chain; recipients receive a verifiable log alongside the payload

## Public Dogfooding Telemetry (vulnerability-as-marketing)

A single primitive that turns the Phase 3.5 telemetry pipeline into a public-trust artifact. The Nimbus maintainers run their own Gateways with telemetry **deliberately enabled** and **deliberately published** to a public dashboard. The dashboard shows aggregate (no-content) metrics about the maintainers' day-to-day usage: how often HITL fires on them, how often the agent admits it doesn't know, p95 query latency, the cost-per-brief ratio. The marketing argument writes itself: "watch what running this thing actually looks like." The argument cuts deeper because Nimbus is the only product in the category that can honestly publish these numbers — cloud agents would have to release competitive performance data they're motivated to hide.

- [ ] **Public dogfooding dashboard at `nimbus-agent.dev/dogfood`** — static site rendered from the same `[telemetry]` payload-safety-gated aggregate counters Phase 3.5 already collects; updated daily from the maintainers' own Gateways. Visible categories: HITL fire rate, refusal rate, average tokens-per-brief, p95 query latency, top-N most-used agents, ratio of corrections to confirmations. **No per-query content.** **No per-user PII.** The dashboard is renderable as static HTML so it's archivable + cryptographically verifiable.
- [ ] **Telemetry publication primitive** — `nimbus telemetry publish --to <signed-endpoint>` extends the existing telemetry flush to optionally publish to a known-pubkey endpoint. The dashboard's endpoint is one such; users who want to run their own dashboard (a team's internal dogfood dashboard) point their telemetry at a different endpoint. Honesty primitive: any user can run the same dashboard against their own team.
- [ ] **Verifiable provenance** — every published dashboard row carries a signature from the originating Gateway's release key. A skeptical reader can verify the dashboard is showing real data from real Gateways and not curated marketing. Composes with the S — Standards EAF verifier CLI shape (same primitive, different payload type).
- [ ] **"What the agent doesn't know" feed** — a publicly-visible feed of the refusal log entries from the maintainers' own Gateways (aggregate, scrubbed of identifying content). Demonstrates the agent does refuse and on what categories of question. Counter-narrative to the "AI is overconfident" framing.
- [ ] **Calibration leaderboard (consensual)** — the maintainers' own per-user calibration curves (from Phase 13 Wave 6) published as opt-in. "Here's how often Nimbus says it's 90% confident and is actually right." Shipping a calibration score publicly is a credibility move no cloud agent has made.
- [ ] **Privacy contract — public-payload safety gate** — extends the existing `bun run test:coverage:telemetry` gate with a `--public-payload` mode that checks the *published* payload (subset of the existing telemetry payload) against an even stricter safety policy: no query strings, no item IDs, no item types beyond their category, no engineer handles. Failing the gate refuses publish.

## Stretch — Internationalisation (i18n / l10n)

The mobile companion is the natural moment to introduce locale awareness; the same string-extraction effort serves the Tauri UI, CLI, and TUI. Does not gate phase completion.

- [ ] **String-extraction pass** — extract all user-facing strings in the Tauri UI (`packages/ui/src/`), CLI (`packages/cli/src/`), and TUI (`packages/cli/src/tui/`) into resource bundles; English remains the source-of-truth locale
- [ ] **Reference locales (3)** — ship Spanish (es), French (fr), and Japanese (ja) as the first three translated locales; community contributors handle additional locales via `packages/locales/<lang>/`
- [ ] **Locale-aware formatting** — date / time / number formatting throughout the UI uses `Intl.*`; CLI respects `LC_TIME` / `LC_NUMERIC` envs
- [ ] **Right-to-left support** — Tauri UI honours `dir="rtl"` for RTL locales; verified with Hebrew sample translation in QA
- [ ] **Indexed-content character-set robustness** — the FTS5 tokeniser handles CJK + non-Latin scripts correctly; verified by an integration test that indexes a Japanese-language Notion page and queries it back

## Acceptance Criteria

- Index syncs between two machines on the same LAN in under 60 seconds for a 50,000-item dataset; no data passes through any external server
- A HITL approval made on the mobile app executes within 5 seconds on the home Gateway; action and approval signature appear in the local audit log
- Removing a YubiKey while the Gateway is running causes credential access to fail gracefully; re-inserting resumes normal operation without re-auth
- A Digital Executor payload reconstructed by M-of-N recipients is byte-identical to the original and its audit chain passes `nimbus audit verify`
- Public dogfooding dashboard at `nimbus-agent.dev/dogfood` updates daily from at least three maintainer Gateways with verifiable Ed25519 provenance per row; the `--public-payload` payload-safety gate refuses publish on any payload containing a query string, item ID, or engineer handle
- A non-maintainer user can run `nimbus telemetry publish --to <their-endpoint>` and stand up their own equivalent dashboard against their own team's Gateways without touching the maintainers' infrastructure
