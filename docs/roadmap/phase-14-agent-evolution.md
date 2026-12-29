# Phase 14 — Agent Evolution / AI v2

<a id="phase-13--agent-evolution--ai-v2"></a>

<a id="phase-13-agent-evolution-ai-v2"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(Phase 13 from 2026-11-26 to 2026-11-30, and Phase 14 before that)*

> **Sequencing (2026-06-17 overlay; superseded 2026-11-26: the phase number is the build order, see [Build order](../roadmap.md#build-order)):** **Pulled forward to slot S2** (Track 1) — the biggest 2026-model lever. Local computer-use (screenshots never leave the machine), sandboxed code execution, and runtime tool-gen are high-time-to-value *and* unfakeable moat. Joined in S2 by the [NEW] overnight local sub-agent fleet (from Phase 31) + BYO-frontier-model routing. See [§ Phase 7+ Sequencing Spine](./historical-sequencing-spine.md#phase-7-sequencing-spine).

**Goal:** Expand Nimbus's intrinsic agent capabilities along four dimensions — multimodal I/O, isolated code execution, computer use, and runtime tool generation. Highest risk-blast-radius phase; structured Core / Stretch so the phase remains shippable even if the most research-adjacent capabilities slip.

> **Composes with Phase 10 (Autonomous Agent):** Phase 10's standing approvals are explicitly **not** extended to Phase 14 capabilities by default. The autonomous agent's incident correlation engine can however invoke Phase 14 capabilities under HITL when the user explicitly approves a multi-step remediation. Phase 14 capabilities can be disabled at the org level via Phase 20's policy-as-code.

## Dependencies

- Phase 4 LLM router + multi-agent orchestration
- Phase 4 Plugin API v1
- Phase 10 standing approvals (Phase 14 explicitly **opts out**; the dependency confirms the gate exists, not that it extends)
- All prior platform phases stable — this phase inherits, never overrides

## Carried in from Phase 9

- [ ] **HITL diff view + edit-before-approve** *(moved from Phase 9 § Desktop Release Vehicle, 2026-12-06, owner ruling)* *(re-homed from Phase 4 § Desktop Application WS5-B, 2026-10-10)* — a diff view for file/code changes in the consent popup, and optional editing of the payload before approving. Overlaps [Phase 9.7 § Wave 1](./phase-09.7-connector-write-enablement.md#phase-97--connector-write-enablement-the-acting-roster)'s *HITL consent preview renderer*; build one renderer, not two.

## Core — Multimodal I/O

- [ ] **Image input — vision-model OCR + scene understanding** — indexed screenshots, design-file thumbnails, whiteboard photos passed to a local or remote VLM (Pixtral, Llama 3.2 Vision, Claude Sonnet / Opus, GPT-4o); structured caption + entity extraction stored as `image_understanding` rows. **Partly shipped in [S2](./s2-local-compute-fleet.md#spine-s2) (noted 2026-10-10):** captions ship — a local Ollama-served VLM since 2026-09-03 (multimodal PR 2) and a per-artifact granted remote describe (`anthropic`/`openai`/`gemini`, I37) since 2026-09-05 (PR 4); entity extraction and a dedicated OCR engine do not, so the row stays open
- [ ] **Video input — local STT + frame captioning** — Loom / Vidyard / meeting recordings indexed via `whisper-cli` STT + periodic frame caption; `video_understanding` rows with transcript, frame captions, speaker diarization. **Partly shipped in [S2](./s2-local-compute-fleet.md#spine-s2) (noted 2026-10-10):** local `whisper-cli` transcripts (2026-09-02) plus a small number of uniformly sampled frame captions (2026-09-03) for files under `[[filesystem.roots]]` and Google Drive / OneDrive / Google Photos artifacts; speaker diarization does not ship (`whisper-cli` cannot do it), so the row stays open
- [ ] **Audio input beyond Phase 4 voice** — long-form transcription with diarization, summary extraction, action-item identification
- [ ] **Image output via local SD/Flux** — `nimbus diagram <description>` produces a draft diagram via locally-installed Stable Diffusion or Flux; HITL on save-to-file; opt-in
- [ ] **Zoom recording frame captions** *(re-homed from the [S2 record](./s2-local-compute-fleet.md#spine-s2), 2026-10-10)* — `connectors/zoom-sync.ts` indexes only a meeting's `TRANSCRIPT` file, so no video/audio recording item exists for the media pass to caption; needs a new indexing path for the recording file plus a cloud-fetch route for it.
- [ ] **Multimodal MCP tools** — `searchLocalIndexImages`, `summarizeVideo`, `extractActionItemsFromAudio`; wrapped via `wrapToolOutput` per invariant `I11`

## Core — Code Execution Sandbox

- [ ] **Local sandbox runner** — Bun + Deno (`--no-net` by default) inside `bwrap` (Linux) / `sandbox-exec` (macOS) / AppContainer (Windows); per-execution capability flags (`--allow-net`, `--allow-fs <path>`, `--allow-env <var>`). Bun shipped 2026-08-23 (`nimbus exec`, I33); Deno not.
- [ ] **Optional remote sandbox adapters** — pluggable adapters for E2B, Modal, Daytona, fly.io machines; enabled only via explicit `[code_execution.remote_sandbox]` config; `enforce_air_gap = true` blocks remote sandboxes regardless of config
- [x] **HITL on every execution by default** — consent dialog shows code body, declared capability flags, expected runtime budget; **standing approvals explicitly NOT supported** in this phase. Shipped 2026-08-23 (`exec/exec-gate.ts`, I33): the owner approves the verbatim body, the resolved capability set and the wall-clock budget before anything spawns.
- [ ] **Output capture and feed-back** — stdout/stderr/exit-code/runtime returned to the LLM via `wrapToolOutput`; binary outputs recorded in audit log. Not shipped as written (2026-10-10): `nimbus exec` is CLI/owner-only, so output returns to the owner and is digested in the `code.execute` audit row; feeding it to the LLM would be model access to execution — see the [S4 carry-in](./carried-into-s4.md#carried-into-s4) for model access to generated tools and computer-use.
- [ ] **`nimbus exec --interactive`** — REPL mode where each agent-emitted code block individually requires Enter-to-approve

## Stretch — Computer Use (browser / terminal / screen)

*Highest-risk capability. Per-action HITL by default; sandboxed runtimes; explicit per-session opt-in.* Design spec: `2026-08-30-s2-computer-use-design.md` — invariant **I35**, static **D26**, schema **V57**. **Status:** the browser lane's HITL gate, structural classifier, session envelope, taint latch, IPC and audit trail shipped 2026-08-30; the **raw-CDP driver** landed 2026-08-31, so the browser lane is reachable by a user who opts in — `[computer_use] enabled = true` **and** `allowed_lanes = ["browser"]`, both, and both default off — on a machine with Chrome, Chromium or Edge installed. The **`terminal` lane shipped 2026-09-01** (`nimbus computer terminal --cwd <dir>`, `allowed_lanes = ["terminal"]`): a sandboxed, line-oriented shell with no network at all, no egress class, and whole-line owner consent before any byte reaches it. It is line-oriented ONLY — `vi`, `less`, `top` and `fzf` do not work, the deliberate cost of § 4.3.1's buffering, and the absence of a tty is what enforces it — and a single approved line can still do arbitrary damage, because the gate proves the owner SAW the command and never that they understood it. **The `screen` lane remains unimplemented, and is deliberately last:** it has no structural classifier available, so its consent degrades to a human reading a screenshot and deciding whether a coordinate is safe — the weakest form of consent in the product — and it is the lane that costs `nimbus prove` its verdict for any window containing one of its actions. Sequencing put it last precisely so it could be dropped without unpicking anything. See [§ Spine S2](./s2-local-compute-fleet.md#spine-s2) for what the browser lane does and does not confine, including its recorded deviation from § 3.5; it is not restated here.

- [x] **Browser automation** — screenshot-grounded; sandboxed Chromium profile with no shared cookies / no shared history. **Gate shipped 2026-08-30, raw-CDP driver 2026-08-31** — a user who opts in (`enabled = true` AND `allowed_lanes = ["browser"]`, both default off) on a machine with Chrome, Chromium or Edge can now open a session. Driven over raw CDP, not Playwright (see Status above).
- [x] **Terminal automation** (2026-09-01) — a sandboxed, **line-oriented** shell: no byte reaches it before the owner approves the COMPLETE line, control characters and bidirectional/zero-width characters are refused rather than buffered, and the shell has no network at all including loopback. No access to the user's shell history or environment — `extensionProcessEnv()` plus a history- and rc-suppressing overlay, and `cmd /D` to suppress the AutoRun registry key. Ships as a **pipe-backed shell rather than a PTY**, a recorded deviation from spec § 3.5: a native PTY module would not survive `bun build --compile`, and the absence of a tty is what enforces the line-oriented bound at the OS level — `vi`, `less`, `top` and `fzf` refuse to start on their own. Full-screen TUIs therefore do not work, which is the deliberate cost of § 4.3.1's buffering.
- [ ] **Screen capture + click** — desktop OS-level click + keystroke; sandboxed application target only (cannot drive Nimbus UI itself, cannot click outside target window). Not started.
- [ ] **PowerShell terminal lane** *(re-homed from the [S2 record](./s2-local-compute-fleet.md#spine-s2), 2026-10-10)* — the terminal lane's shell registry ships `sh` and `cmd` only. Adding `pwsh` needs its four-location `$PROFILE` chain suppressed, PSReadLine's ANSI output and input-line rewriting handled, and host-width-dependent object formatting dealt with on a lane with no tty. Additive: one registry entry plus its own env overlay, no gate change.
- [ ] **Action-stream audit** — every emitted action recorded with screenshot before/after for screen capture, DOM snapshot before/after for browser; supports post-incident replay. **Narrowed by design, not merely unshipped:** screenshot pixels are never written to disk on any lane (BLAKE3 digest only), so browser-lane replay is DOM-based (`cu_action.dom_before`/`dom_after`, V57) and the screen lane's replay — once it ships — will be a digest-and-coordinate stream rather than an image record.

## Stretch — Tool Generation & Fine-Tuning

*Moved here from Phase 10 on 2026-11-23 (owner ruling 15; they do not gate S4 and are not built); they are the three open rows below.*

- [ ] **LoRA adapter training** *(owner ruling 15, 2026-11-23; moved from Phase 10 2026-11-26)* — train lightweight adapters on the user's own writing style (emails, Slack messages, Notion pages, PR descriptions) using local NPU/GPU; model: Llama 3 or Mistral base; no data leaves the machine
- [ ] **Domain-specific recall** *(owner ruling 15, 2026-11-23; moved from Phase 10 2026-11-26)* — fine-tuned adapter improves agent's ability to match user naming conventions and project context when drafting or classifying
- [ ] **`nimbus model train --adapter writing-style`** *(owner ruling 15, 2026-11-23; moved from Phase 10 2026-11-26)* — background fine-tuning job; `nimbus model status` shows progress; adapters versioned and rollback-safe

- [x] **Runtime tool generation** — agent writes its own MCP tool stub; runs `@nimbus-dev/sdk` contract test; if green, registers ephemerally for the session only; HITL per tool registration. **Shipped in a different shape (2026-09-09/10):** OWNER-initiated via `nimbus tool create`, where a model drafts the body and input schema and the owner approves the verbatim artifact (I39); there is no SDK contract-test step — a validation ladder and a pre-consent confinement probe run instead. Agent-initiated proposal did not ship and is a recorded deferral — see its own row below (2026-10-10).
- [x] **Tool persistence** — `nimbus tool save <session-tool-id>` promotes ephemeral tool to a named installed extension after manual review; standard SHA-256-verified extension manifest path. **Shipped in a different shape (2026-09-10):** `nimbus tool save` persists a signed artifact verified by a Vault-key Ed25519 signature on every load and spawn (I40, schema V61), not an extension-manifest hash.
- [ ] **Agent-initiated tool proposal** *(re-homed from the [S2 record](./s2-local-compute-fleet.md#spine-s2), 2026-10-10)* — the model proposes a network-reaching tool mid-conversation (`allow_agent_initiated` + `allowed_hosts`, a mid-turn consent pause, an approval prompt disclosing that the agent initiated it). Every toolgen capability that shipped is owner-initiated. Needs its own consent-UX design pass, and follows [S4](./carried-into-s4.md#carried-into-s4)'s model access to generated tools, without which a proposed tool has no model-facing caller.
- [ ] **Local instruction fine-tuning** — full-precision instruction-tune of small models (3B–7B) on tool-use traces + writing samples; output as GGUF in local model directory
- [ ] **Tool-use trace dataset builder** — `nimbus dataset build --from-audit --kind tool-use` produces JSONL ready for the fine-tuner; user reviews + edits before train start
- [ ] **Adapter rollback safety** — every fine-tune output is rollback-safe; previous adapter retained until explicit promotion

## Stretch — Bring-Your-Own-Model Routing

- [ ] **Bedrock/SigV4 and a local OpenAI-compatible runtime** *(moved from Carried into S7, 2026-11-26)* (from the S2 record's *Bring-your-own-frontier-model routing* row, "Still open") — `llm/` carries adapters for Anthropic, OpenAI, Gemini, xAI, Ollama and llama.cpp only. The OpenAI adapter hardcodes `isLocal = false` (I34), so pointing it at a loopback OpenAI-compatible server would be treated as remote by air-gap refusal and the I29 `model` appender; a local runtime needs its own adapter that derives locality from its base URL. The llama.cpp adapter calls llama-server's native `/completion`, not an OpenAI-compatible endpoint.

## Org-Level Lockoff

- [x] **Capability disable via Enterprise policy** — `nimbus.policy.toml` honours `[policy.capabilities.ai_v2]` block. **Twelve** names as of 2026-11-26 (`code_execution`, `computer_use`, `tool_generation`, `multimodal_input`, `local_finetuning`, `agent_fleet`, `user_mcp_model_access`, `mcp_capture`, `mcp_action`, `connector_write_model_access`, `standing_approvals`, `toolgen_model_access`; the details of the first seven follow), and the enumeration is derived from `AI_V2_CAPABILITIES` (`packages/gateway/src/policy/types.ts`), which is the SSoT — nothing audits this list, so re-derive it rather than bumping the count: `multimodal_input = false`, `code_execution = false`, `computer_use = false`, `tool_generation = false`, `local_finetuning = false`, `agent_fleet = false` (added 2026-09-07 with the overnight fleet), `user_mcp_model_access = false` (added 2026-10-09: no user MCP server registered with `--model` is offered to the engine agent — and, since 2026-10-17, no extension approved with `--model` either; enforced at the tool source, fail-closed when the policy accessor is absent; the owner's own `nimbus connector call`/`tools` is unaffected). Each false value disables the corresponding capability, read at gateway startup for most names; `user_mcp_model_access` is instead read on every turn, so it takes effect from the next turn (a turn already in flight keeps the tool list it built); required by regulated industries. An unrecognised name in that block is ignored rather than carried, so a typo cannot masquerade as a lockoff nobody enforces. *(Dependency, moved here from the phase Dependencies list 2026-11-26: this row alone needs [Phase 12 (now Phase 20) Enterprise](./phase-20-enterprise.md#phase-20--enterprise) policy-as-code, the org-level disable mechanism; nothing else in Phase 14 does.)*

## Cost clean-up (moved from Phase 7)

- [ ] **Cost garbage collection: the deletion half** [NEW] *(moved from Phase 7 on 2026-11-27, owner ruling of 2026-11-26 in the Cost Pack spec)* *(moved from Phase 10 on 2026-11-23, owner ruling 11)* — queue the orphaned resources `nimbus cost waste` lists for deletion behind one HITL click; it needs a connectors release with read and delete tools for volumes, snapshots and IPs, new Wave 4 rows and an owner ruling.

## Acceptance Criteria — Core (gates phase)

- A 5-minute Loom recording indexed via local STT + frame captioning produces a `video_understanding` row with non-empty transcript and at least one frame caption; verified e2e on Windows + macOS + Linux
- `nimbus ask "what did I demo in the recording from yesterday?"` returns a coherent answer derived from the `video_understanding` row alone
- `nimbus exec` runs an agent-written 5-line Python script in the local sandbox with `--allow-fs /tmp` capability; HITL fires before execution; output captured; audit log records code body, capability grant, exit code, stdout/stderr digest
- A code execution attempting to write outside `/tmp` fails closed; the agent is told the operation was denied
- `enforce_air_gap = true` blocks the remote sandbox adapter even when configured; verified by integration test
- Privacy contract: no image / video / audio body data leaves the machine without explicit user opt-in for that artifact

## Acceptance Criteria — Stretch (does not gate phase)

- Browser automation completes a 3-step task (login → search → screenshot) against a sandboxed Chromium profile with HITL on every action; verified manually on Windows + macOS + Linux
- An agent-generated MCP tool passes the contract test and registers ephemerally for the session; the tool is unavailable in a fresh session unless promoted via `nimbus tool save`
- A local instruction fine-tune of a 3B model on a 1k-row tool-use dataset completes in under 30 minutes on a mid-range GPU; resulting GGUF appears in `llm.listModels`; rollback works without restart
- Computer use, code execution, and tool generation share a single audit-log fingerprint format that lets `nimbus audit replay <session-id>` deterministically reconstruct what the agent did
