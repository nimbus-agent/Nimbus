# Phase 31 — The Agent Society

<a id="phase-27--the-agent-society"></a>

<a id="phase-27-the-agent-society"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 27)*

> **Research Horizon — primitive harvested (2026-06-17 overlay):** the overnight local sub-agent **fleet** lands early in **Track 1 / S2**. What stays here: the full standing, safe agent-organization. See [§ Phase 7+ Sequencing Spine](./historical-sequencing-spine.md#phase-7-sequencing-spine).

**Goal:** Exploit zero-marginal, rate-limit-free local compute to run what metered clouds can't — a tireless tier-0 on-call Captain and a standing agent organization — **made safe only by the structural irreversible boundary + a do-no-harm host scheduler**. Embodies **`M3` (Accountable Autonomy)** (not a new North-Star). The killer demo, productized.

> **Composes with Phase 30 (leases / egress budgets / reversibility floors — hard dependency), Phase 17 (the interactive copilot it escalates from), Phase 10 (standing approvals + the taint barrier), Phase 4 (multi-agent), Phase 16 (biometric irreversible-edge HITL), Phase 26 (`I24` taint barrier).**

## Non-negotiable guardrails

- **The taint barrier is a hard dependency:** a Captain mitigation whose trigger derived from attacker-influenceable content (a poisoned log line) **falls back to HITL** — injected content can never drive an autonomous action, even a reversible one (`I24`). *(The single most important guardrail in this phase.)*
- **Rotation-slot accountability:** the human on-call is always notified the Captain holds / held the slot; the Captain hands the slot back / escalates within a bounded timeout; no silent autonomous tenure.
- **Do-no-harm to the host:** autonomy yields to the user's real work; an incident lease carries precedence over background society tasks.

## Wave 1 — The Captain

- [ ] **Autonomous on-call Captain** — Phase 17's copilot **minus the human-in-the-loop on reversible actions**: it receives the page, runs the Phase 17 investigation (referenced, not recapitulated), performs pre-authorized reversible mitigations bounded by a Phase 30 capability lease + egress budget + bonded undo + reversibility floor, and pulls a human in via Phase 16 biometric HITL **only at the irreversible edge** with a confidence + cited-evidence brief. Safe only because the executor structurally forbids crossing the irreversible boundary.

## Wave 2 — The society + its economy

- [ ] **Local compute economy (load-bearing prerequisite)** — one PAL-resident scheduler: probe host class (laptop / workstation / NPU) → select a capability tier → admit / defer per live battery / thermal / contention, with graceful degradation. "Free FLOPs" is real on an idle workstation and a thermal / UX disaster on a laptop on battery; this scheduler is what makes standing autonomy honest.
- [ ] **Nimbus Guild** — a persistent local multi-agent org with roles + a tamper-evident minutes book (anchored externally); every Guild item inherits the `I11` / `I24` taint constraint and runs as a host-idle society task (including `M1` / Phase-10 memory consolidation — not a separate "dream loop").

> **Deferred / cut:** on-device speculative-reasoning ensembles → stretch (unproven on local FLOPs; value hinges on a trustworthy verifier — the open problem); a nightly "dream" loop → folded into Phase 10 memory + the idle scheduler; energy-attested autonomy → cut (per-process joule telemetry isn't uniform across the win32 / darwin / linux PAL backends → fails platform equality by construction).

## Acceptance Criteria

- On a seeded reversible bad-deploy incident, the Captain investigates, performs the pre-authorized reversible rollback within its lease + egress budget, and surfaces an irreversible follow-up step for biometric HITL only; `nimbus audit replay <incident-id>` reconstructs every step and the human on-call was notified the Captain held the slot.
- A Captain mitigation whose trigger derived from `untrusted`-tagged incident content falls back to HITL (does not auto-act); an over-budget or lease-expired action aborts before the connector.
- On a battery-constrained host the scheduler defers non-incident society tasks while an incident lease still runs (precedence stated); the Guild minutes book is anchored externally.
