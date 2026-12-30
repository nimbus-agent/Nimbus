# I3 — HITL gate consults `action.type`, not `payload.mcpToolId`

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Defense:** the executor calls `HITL_REQUIRED.has(action.type)` exactly. `HITL_REQUIRED_BACKING` stores **logical action types** (`file.move`, `email.send`, `github.pr.merge`, …) — not connector-specific MCP tool ids (`filesystem_move_file`, `gmail_gmail_message_send`). The dispatcher uses `payload.mcpToolId` as a routing hint to pick the right MCP tool inside the matched action class, with one bound: a connector-write tool runs only under its own row's action type (`github_pr_merge` only under `github.pr.merge`, the I53 pairing), so a hint naming a write tool under any other type is refused at the gate and again in the dispatcher. The gate still consults `action.type` alone for the HITL decision.

**Wired at:** `executor.ts` `ToolExecutor.gate()` — `HITL_REQUIRED.has(action.type)`. The earlier fix `ae27fe9` resolved `mcpToolId ?? action.type` and looked it up in `HITL_REQUIRED`; that opened a *new* bypass (since the set holds action types, not MCP ids, every `mcpToolId`-bearing action skipped the gate). Reverted in `2c9ff06`.

**Anti-pattern:** any code that gates on `payload.mcpToolId`, `resolvedToolId`, or any other dispatch hint. The chain-C4 risk (planner emits `{ type: "files.list", payload: { mcpToolId: "github_repo_pr_merge" } }`) is *not* closed at the executor layer; it is mitigated by trusting the planner to emit the correct `action.type` and by the `<tool_output>` envelope (I11) on the LLM-facing path.

**How to comply:** when adding a new destructive action class, add the **logical type string** to `HITL_REQUIRED_BACKING`. Do not add MCP tool ids to that set; do not gate on `mcpToolId` anywhere.

## Migrated rationale (2026-05-28)

No unique narrative beyond the connector dispatch table documented under [I2](./i02-hitl-frozen-set.md#i2--hitl-frozen-set-membership). The I3 anti-pattern (gating on `mcpToolId`) is already fully covered by the existing section. No additional subsection needed.
