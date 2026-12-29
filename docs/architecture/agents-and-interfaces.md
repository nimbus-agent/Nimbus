# Multi-Agent Runs, Voice and the Terminal App

Part of [Nimbus Architecture](../architecture.md).

## Multi-Agent Orchestration

The multi-agent system extends the single-agent cognitive loop with a **Coordinator** layer. The Coordinator decomposes complex tasks into independent sub-tasks and dispatches each to a **Worker** agent with an isolated tool scope.

```text
[Coordinator Agent]
    ├── Decomposes intent into parallel sub-tasks
    ├── Assigns each sub-task a scoped tool set
    └── Collects + merges results
          │
          ├── [Worker A] — isolated tool scope (e.g. search, file.get)
          ├── [Worker B] — isolated tool scope (e.g. calendar.query)
          └── [Worker C] — isolated tool scope (e.g. repo.list, pr.get)
                │
                A Worker holds no HITL gate of its own.
                The Coordinator CANNOT approve on behalf of the user.
```

**Loop guard invariants — structural, not configurable via IPC or extension API:**

| Guard | Environment variable | `[llm]` key | Default |
|---|---|---|---|
| Max sub-agent recursion depth | `NIMBUS_MAX_AGENT_DEPTH` | `max_agent_depth` (1–10) | `3` |
| Max sub-tasks per coordinator | `NIMBUS_MAX_TOOL_CALLS_PER_SESSION` | `max_tool_calls_per_session` (1–200) | `20` |
| Agent step budget for `nimbus ask` / `agent.invoke` | `NIMBUS_ASK_MAX_STEPS` (1–64) | — | `20` |

The two coordinator caps are resolved once at boot by `engine/agent-limits.ts` — per key, an env var that is set and valid wins over the `[llm]` key, which wins over the default (the TOML keys were parsed but read by nothing until 2026-10-10) — and `gateway.ping`'s `agentLimits` reports the resolved values. Both are checked in `AgentCoordinator.run` *before* any sub-task is dispatched: exceeding either throws a typed `AgentLimitError` (`limit: "depth" | "tool_calls"`, `cap`, `attempted`) whose message starts `ERR_AGENT_LIMIT_REACHED:`, so no sub-agent for that batch starts. Every built-in brief runs its coordinator inside a fire-and-forget task, so the error reaches a client as the `error` string of `<agent>.briefError`, not as a JSON-RPC error response; no notification is sent for it. Stated bound: the tool-call cap counts sub-tasks per coordinator, and each brief builds its own coordinator with a fresh counter — it is not a per-conversation tool-call budget.

**The agent a turn answers as is reported, not guessed.** `agent.invoke`'s `agent` is free text resolved by `packages/gateway/src/engine/agent-choice.ts` `resolveAgentChoice`: `nimbus`, `devops` or `research`, trimmed and case-insensitive, and anything else is the default agent marked `known: false`. The reply carries `agentChoice: { requested, answeredBy, known }` whenever the request named one, so a client can tell an honoured choice from a fallback; unknown names are answered rather than refused because chat scopes with other names already exist. The local router has no Mastra agent, so `RunAskParams.agentName` carries the name to it, and its system prompt starts from the same `AGENT_FOCUS` text the Mastra agents' instructions do. `engine.askStream` reads no `agent` and always answers as the default.

**The indexed context of a conversational turn** (`engine/run-ask/local-context.ts` `buildLocalIndexedContext`; built for every turn the local router answers: no agent is configured, the local router is preferred, or air-gap is enforced). Items are found by the question's words: a primary search (keyword, fused with vectors when embeddings are available), quoted phrases, a repo-slug lookup for GitHub, and, only when those found nothing, a retry on the single most distinctive word. Since 2026-12-24 a question that names a kind of item (`engine/run-ask/item-kinds.ts`: commits, dependencies) also gets items of that kind (the newest commits; a dependency's stored time is the sync's, so those are in no order of their own), inside the sources the question is limited to, because a commit or a dependency holds none of the question's words. The kind items take at most half the limit (`NIMBUS_ASK_CONTEXT_ITEMS`, default 8), shared between the kinds named, and are placed first and outside the per-service round-robin (`capPerService`) that shares the rest among the keyword results; the header, and the note under the answer, say when the index holds more of a kind than are shown. An item carries `date` only for a (service, type) pair whose writer is known to store the thing's own time (today `filesystem` / `git_commit`; most sync writers store the time of the sync), and `author` (a display name with any word holding an `@` dropped) only on the local owner's own turn (`isLocalOwnerTurn`) and when `answeringLocally` holds, the two I61 checks: a ChatOps or HTTP reply leaves the machine whatever model wrote it, and the context also reaches a remote model, through a remote route or through the agent taking over a failed local turn. A point-in-time turn gets no kind items, no `date` and no `author`. `ask.explainLast` records the pass as `{ kind: "item-kind", type }`.

**Step-budget exhaustion is disclosed, not silent.** The conversational agent runs with `maxSteps = NIMBUS_ASK_MAX_STEPS`. When a turn ends with `finishReason === "tool-calls"` and at least that many steps — the model still wanted tools when the cap stopped it — `run-conversational-agent.ts` appends a fixed, deterministically constructed line to the reply (and, when streaming, as a final chunk): `Note: this answer stopped at the N-step tool budget before the model finished; it may be incomplete. Raise NIMBUS_ASK_MAX_STEPS to allow more.`. A turn that finished normally exactly at the cap is not exhausted, and the toolless local-router path never is. The explain record (`nimbus explain last`) gains `stepBudgetExhausted: { cap, used }`, and `agent.invoke` sends the acting session — UNICAST, never a broadcast — an `agent.gasLimitReached` notification `{ limit: "steps", cap, used, streamId? }`. ChatOps, `workflow.run` and `engine.askStream` get the disclosure line only. The notification is not a `gateway.event` kind and is not classified in the Tauri bridge.

## Voice (not shipped) and Rich TUI

**Voice is not a shipped capability.** `packages/gateway/src/voice/` and `ipc/voice-rpc.ts` exist (STT via `whisper-cli`, TTS via `say` / SAPI / `espeak-ng`, an opt-in wake-word loop), but no production code constructs a `VoiceService`, so every `voice.*` IPC method falls through to `Method not found`, and there is no CLI or desktop entry point. It is recorded as dark code in [`ecosystem-roadmap.md` § Track 0](../ecosystem-roadmap.md#track-0--shipped-but-dark). Not to be confused with the `[persona] voice` key (answer register) or the local `whisper-cli` transcription `nimbus media understand` runs over audio/video files, both of which ship.

**Rich TUI** (`nimbus tui`) — an Ink-based terminal layout over the **existing JSON-RPC 2.0 IPC socket** (no new Gateway API surface), using `@nimbus-dev/client` IPC transport. It is one column: finished entries are printed once with Ink's `<Static>`, and only the running block, the working line, one box and a status line are redrawn, kept below the terminal's height. The state lives in one store outside React, so a key or a gateway event acts on what is true at that moment, and one hook owns the keyboard. HITL consent (`consent.request`) is printed whole into the conversation and answered in a two-choice box with Reject selected; an approving key counts only after the box has been on screen for 1 s with no other key in the last 500 ms. A request that needs a typed confirmation is declined there, since only the line-mode CLI prompt can collect the text. Its `/` commands read the two status polls or start a new session; `/standup` calls `agents.standup` and waits for `standup.briefReady` / `standup.briefError` with its session id. The transport's `onClose` puts the app into the disconnected state, so an answer or a standup under way does not wait for a gateway that is gone.
