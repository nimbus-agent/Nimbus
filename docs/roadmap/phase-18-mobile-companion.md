# Phase 18 — Mobile Companion

<a id="phase-135--mobile-companion"></a>

<a id="phase-135-mobile-companion"></a>

<a id="phase-16--mobile-companion"></a>

<a id="phase-16-mobile-companion"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 16 until 2026-11-30, and Phase 13.5 before 2026-11-26)*

> **Sequencing (2026-06-17 overlay; superseded 2026-11-26: the phase number is the build order, see [Build order](../roadmap.md#build-order)):** **Track 2.** Depends on Phase 16 (mesh addressing) + Phase 17's assembled-brief schema, so it slots after those — *not* freely independent (unlike Phase 9). See [§ Phase 7+ Sequencing Spine](./historical-sequencing-spine.md#phase-7-sequencing-spine).

**Goal:** Solve the on-call engineer's "the agent is on the laptop in my bag" problem by shipping a **passive viewer** mobile app that pairs to the user's own desktop gateway over the existing Phase 16 sovereign-mesh primitive. The mobile app **does not execute the agent locally** — it receives push notifications for HITL consent and assembled briefs, and forwards the user's approve/reject decision back through the mesh. iOS first; Android follows in a v0.2 of the same phase. Discipline: this phase is one platform, one persona (the user already running on-call from their own desktop), one job (receive + decide). Resist scope creep into "agent on phone."

> **Composes with Phase 16 (Sovereign Mesh):** the laptop ↔ phone link is the existing Noise pairing flow (`I56`), extended with an opt-in push relay through APNs (Apple Push Notification service). Messages sent over the relay are *already encrypted* end-to-end by the mesh; APNs sees only an encrypted envelope.
>
> **Composes with Phase 17 (The On-Call Copilot):** Phase 17's predict/understand/mitigate/coordinate loop generates the briefs the mobile companion displays. The companion is the **mobile presentation layer** for the Phase 17 agent, not a re-implementation.

## Dependencies

- Phase 4 encrypted LAN remote access (Noise sessions since `I56`, peer-pairing flow)
- Phase 16 sovereign mesh (peer addressing across networks)
- Phase 17 (or earlier) assembled-brief format — the schema the mobile app renders
- Apple Developer Program enrollment (also needed for [desktop code signing](./desktop-code-signing.md#desktop-code-signing-a-separate-owner-item))

## iOS (v0.1)

- [ ] **`nimbus-companion` iOS app — passive viewer only** — SwiftUI app, minimum iOS 17. Three screens: (a) **Pairing**, a one-time setup that exchanges X25519 keys with a host gateway using the existing 20-character base58 pairing code displayed on the host CLI / Tauri UI, (b) **Inbox**, a list of HITL consent requests + assembled briefs received from paired hosts, (c) **Brief Detail**, a read-view of a single brief or HITL request with Approve / Reject buttons. **No query input. No on-device agent. No local index.** Resist the temptation to add either.
- [ ] **APNs push relay (encrypted envelope)** — the host gateway sends a NaCl-box-sealed envelope to APNs targeting the paired device token; APNs forwards the wakeup; the iOS app decrypts the envelope using the locally-stored shared key. APNs sees only the encrypted blob + device token; it cannot read brief contents or HITL action details. **APNs is a wakeup channel, not a data channel** — the device pulls the actual brief over the sovereign-mesh link after wake.
- [ ] **HITL round-trip** — Approve / Reject in the iOS app builds an `agents.hitl.respond` payload, encrypts it with the same shared key, sends it back through the mesh (with APNs as the wakeup if the host is asleep). The host's existing HITL gate is the source of truth — the phone is a remote consent surface, not a separate authorization path.
- [ ] **Multi-host pairing** — a single iOS app can be paired to multiple host gateways (the user's laptop + the user's desktop + a shared on-call machine). Inbox shows the source host on every row; Approve/Reject is per-message routed to the originating host.
- [ ] **Offline behavior** — when the host is unreachable (laptop closed, no network), inbox displays the last-known cached briefs but Approve/Reject is disabled with a clear "host offline" indicator. No queueing — pending HITL gates the action; if the user wants the action they re-trigger from the desktop when reachable.
- [ ] **App Store distribution** — submitted to the App Store under the same Apple Developer Program enrollment that the desktop app's macOS notarization needs. Open-source under AGPL alongside the rest of the gateway; the App Store binary is a distribution channel, not a closed fork.
- [ ] **Privacy + tracking posture** — explicit "no analytics, no third-party SDKs" stance in the App Store privacy nutrition label. The only network calls are APNs (Apple) and the paired hosts (the user's own machines). Confirmed in app review.

## Companion-Aware Gateway Surface

- [ ] **`nimbus companion pair` CLI** — generates the 20-character base58 pairing code, displays it for the user to type into the iOS app, opens a 5-minute pairing window using the existing LAN pairing flow.
- [ ] **`nimbus companion list-devices`** — shows paired devices with last-seen time and last-received-message time.
- [ ] **`nimbus companion revoke-device <id>`** — removes a device's stored shared key; sends a final "you've been unpaired" message; the device's inbox stops receiving on next poll.
- [ ] **HITL push routing config** — `[companion].push_categories = ["hitl", "incident", "agent-brief"]` per-category opt-in; e.g., a user can opt into HITL pushes but not into morning briefings.
- [ ] **Tauri Companion settings panel** — list paired devices, revoke, regenerate pairing code, configure push categories.

## Stretch (does not gate phase completion)

- [ ] **Android companion v0.2** — Kotlin / Jetpack Compose app, same surface shape, Firebase Cloud Messaging as the wakeup relay (envelope encryption identical to APNs; FCM sees only the encrypted blob).
- [ ] **Voice approval on iOS** — Siri shortcut + voice intent: "Hey Siri, ask Nimbus to approve the deploy" round-trips an approval. Stretch because the Siri intent UX is a non-trivial design surface and the security review needs more work.
- [ ] **Apple Watch companion** — receive + Approve / Reject from a watch face. Builds on top of the iOS app's pairing + key store. Stretch — watchOS adds a per-platform surface for marginal incremental value.
- [ ] **Voice-only ambient mode** — a session mode optimized for hands-free use (walks, driving, cooking, the gym). Pulls the existing Phase 4 STT/TTS primitives onto the iOS app via the sovereign-mesh link: the user speaks a query on the phone, audio is streamed encrypted to the desktop Gateway where Whisper.cpp transcribes locally (audio never reaches Apple's servers), agent runs, TTS response is streamed back. Conversations stay continuous via a configurable wake-phrase ("Hey Nimbus") and silence-detection. Briefs are auto-shortened to "speakable" length (configurable; default 3 sentences for ambient-mode delivery). **Discipline:** no on-device STT/TTS in v0 — the mesh-to-Whisper round-trip is the privacy story; on-device falls back to the cloud sandbox iOS provides, which is the exact compromise this phase exists to avoid.

## Acceptance Criteria

- A fresh iOS device pairs with a fresh gateway in under 60 seconds using the `nimbus companion pair` flow, exchanging X25519 keys via the existing pairing primitive with no third-party broker.
- An HITL consent request fired on the laptop arrives as an iOS push within 5 seconds when both devices are online; the approve / reject decision arrives back at the laptop within 3 seconds of the user's tap; the host's HITL gate sees the decision as if the user had clicked Approve in the Tauri popup.
- The APNs envelope never carries plaintext brief content or HITL action details — verified by inspecting the APNs payload in transit during an integration test against Apple's sandbox APNs environment.
- The App Store privacy nutrition label correctly reports "no analytics, no third-party SDKs" and the App Store reviewer approves on first submission.
- A revoked device's inbox stops receiving messages within 60 seconds; the host gateway logs the revocation in the audit chain.
- An offline-host scenario degrades gracefully: the iOS app displays cached briefs read-only and disables Approve / Reject with a clear "host offline" message; no spurious approvals or queued-but-lost decisions.
