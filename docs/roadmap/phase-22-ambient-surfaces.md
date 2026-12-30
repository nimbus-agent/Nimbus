# Phase 22 — Ambient Surfaces

<a id="phase-19--ambient-surfaces"></a>

<a id="phase-19-ambient-surfaces"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 19)*

**Goal:** Make Nimbus present-tense across non-screen surfaces — wearables, voice-first, head-mounted displays, and physical actuation — while keeping the **local-first, no-relay, HITL-gated** architecture intact. This is the highest-risk phase in the roadmap: small audiences, hardware constraints, platform sandboxes (visionOS, Home Assistant, etc.) that may shift under us. Structured Core / Stretch so the phase ships if any one ambient surface lands; the rest can slip.

> **Composes with Phase 16 (Sovereign Mesh):** every ambient surface is a *paired peer* in the mesh — no new wire format. The XR companion, the voice-only deep mode, and the Home-Assistant integration all use the existing Noise channel + the same biometric-HITL primitive Phase 18 ships.
>
> **Composes with Phase 18 (Mobile Companion):** the voice-only mode declared as a stretch in Phase 18 is **promoted to Core here** because the phone is the dominant ambient surface; XR is the secondary surface. Phase 18 keeps the iOS passive-viewer code; Phase 22 adds the always-listening + always-speaking layer on top.
>
> **Not the contextual client surfaces.** The editor and browser clients — including the browser gateway client's ambient panel — are *on-screen* surfaces over the already-shipped IPC/HTTP contract, and they are sequenced in [§ Track 2 → Client surfaces](./client-surfaces.md#client-surfaces), not here. Phase 22 is deliberately scoped to the **non-screen** surfaces (voice, XR, physical actuation), whose risk profile is hardware and platform-sandbox risk rather than product risk. Nothing in Phase 22 gates the browser or editor client, and the word "ambient" is doing different work in each place.

## Dependencies

- Phase 4 STT/TTS primitives + voice wake-word loop — **written but not wired** (corrected 2026-10-10, per Phase 4's 2026-10-07 correction): no production code constructs a `VoiceService`, so every `voice.*` method answers `Method not found`; see *Wire the Phase 4 voice primitives* below
- Phase 16 sovereign mesh + biometric HITL + audit-log signing
- Phase 18 mobile companion (the platform the voice layer rides on)
- Apple Developer Program enrollment (also needed for Phase 18 and desktop code signing); Meta Quest developer account (for the XR stretch)

## Core — Voice-First Ambient Mode

The flagship ambient surface. Promoted from Phase 18 stretch to Phase 22 core because the on-call + commute + cooking + workout use cases are real and the existing STT/TTS infrastructure is most of the work. (Corrected 2026-10-10: that infrastructure exists as code but is unreachable until the first row below lands.)

- [ ] **Wire the Phase 4 voice primitives** *(added 2026-10-10)* — construct a `VoiceService` in production and attach it to the IPC server (`CreateIpcServerOptions.voiceService` is never supplied), so the five `voice.*` methods stop answering `Method not found`, and give them a CLI or desktop entry point. Prerequisite for every row in this section.

- [ ] **Always-listening mode (opt-in)** — extends the Phase 4 wake-word loop to run continuously on the mobile companion with the existing "Hey Nimbus" trigger. Audio buffer is **encrypted on the phone before mesh transit** (NaCl box keyed to the paired Gateway); the audio never reaches Apple / Google's servers. Whisper.cpp transcription runs on the paired Gateway. Idle audio (no wake-word match within the configurable rolling window) is discarded — never stored, never indexed.
- [ ] **Conversational continuation** — successive queries in a 60-second window share session context without re-stating; silence-detection ends the session naturally. Configurable session timeout. HITL surface for any action shifts to the biometric primitive in Phase 16 — voice-only approve requires FaceID confirmation, not a voice "yes."
- [ ] **Speakable brief format** — every brief output by the built-in agents gets a `--speakable` mode that returns a 1–3 sentence summary version optimized for TTS playback. Long form available on follow-up ("Nimbus, tell me more"). Read-only; no HITL.
- [ ] **Ambient-mode privacy mode** — when paired Gateway detects mesh activity from the always-listening surface (any wake-word event), an in-band signal triggers the tray indicator + a brief audit-log entry. User can `nimbus voice mute` at any time on either side to suspend the loop; mute persists across sessions until explicitly resumed. Defensive privacy posture: there is no silent always-on; the loop's presence is always visible.

## Stretch — XR Companion

- [ ] **visionOS companion** — Vision Pro passthrough sidebar that renders assembled briefs while the user is doing something else. Pairs with the desktop Gateway via the same mesh primitive as the iOS app. Briefs render as fixed panels in the user's environment; no agent execution on the headset; HITL prompts surface as native visionOS modals with biometric (Optic ID) approval. **Discipline:** read-only briefs in v0; no in-headset query input (the visionOS keyboard UX is genuinely poor and would push the design in the wrong direction). Stretch because the audience is tiny and visionOS APIs are still settling.
- [ ] **Meta Quest companion** — same shape as visionOS, different SDK. Lower priority but socially-shared because the audience is younger. Stretch.
- [ ] **Apple Watch passive viewer** — already a Phase 18 stretch; cross-referenced here.

## Stretch — Physical Actuation (Home Assistant integration)

- [ ] **Home Assistant connector** — index a local Home Assistant deployment (rooms, devices, automations, sensors); read-only. New `home_device` / `home_automation` item types.
- [ ] **Context-aware home actuation behind HITL** — `nimbus ask "dim the lights, I'm shipping a hotfix"` resolves to a Home Assistant scene change via the existing HITL gate. The phrase "context-aware home automation that knows your codebase context" sounds bizarre until you try it; the local-first model is exactly what enables it.
- [ ] **Bridge-to-physical-actuator security model** — every physical actuation (lights, locks, thermostats) is classified by reversibility (light = reversible, lock = irreversible, thermostat = bounded-reversible) and gated accordingly. Locks default to never-HITL-auto (always require explicit user) per Phase 17's reversibility-is-classified-not-assumed rule.

## Stretch — Wearable Health Companions (read-only)

- [ ] **Whoop / Oura / Garmin / Apple Health integration via filesystem export** — already covered as a stretch in Phase 15's `nimbus health`. Referenced here because the ambient-surface framing fits — the device is the source, the Gateway is the index. **Strict privacy contract:** as in Phase 15, never federated by default.

## Acceptance Criteria (track-level; not gated by any single sub-section)

- Core voice-first mode round-trips a "Hey Nimbus, what's burning?" query end-to-end (wake-word detection on phone → mesh-encrypted audio transit → Whisper.cpp transcription on Gateway → agent execution → TTS playback on phone) in under 10 seconds on a mid-range laptop + iPhone 15 / Pixel 9; audio never leaves the user's devices, verified by network inspection.
- The always-listening mode's mute toggle suspends the wake-word loop within 1 second on both ends; the audit log records every mute / unmute event.
- An XR-companion brief renders in visionOS within 5 seconds of being pushed from the Gateway; HITL approval via Optic ID round-trips back to the Gateway within 3 seconds.
- A Home Assistant scene change triggered via `nimbus ask` always gates on HITL with a structured before/after preview; locks never bypass HITL regardless of session-level standing approvals.
