/** The fixed limits and fixed reply texts of the chat surface. */

/**
 * A readability cap, conservatively under every platform ceiling — not a specific Slack/Teams
 * limit asserted from this repo (the connector body that actually calls chat.postMessage lives
 * in the separate nimbus-mcp-servers repo and is not installed here, so neither platform's real
 * ceiling can be verified from this codebase). A multi-kilobyte wall of markdown in a shared
 * channel is already past readable regardless of what either platform would technically accept,
 * and bytes ≤ chars keeps the cap conservative rather than generous.
 *
 * FIX 2 (whole-branch review) corrected a claim this comment used to make: `truncateBrief` does
 * NOT simply "never drop a disclosure regardless of the cap chosen". It still never drops a
 * DISCLOSURE (I31's `## Gaps` and negotiate's two sections) — but this cap always binds. When
 * even the disclosure-only reserved content alone cannot fit (rare, and rarer still now that the
 * chat surface clamps `glossary`'s `limit`, see `CHATOPS_GLOSSARY_LIST_LIMIT_MAX` below), it is
 * cut too, with an unambiguous "content was cut" notice — a truncated message is better than one
 * the platform silently mangles server-side for exceeding its own limit. `## Terms`
 * (`glossary` list mode's entry table) is shrunk FIRST, before any disclosure content is ever
 * touched: it is reserved for SYNTHESIS integrity, not disclosure — see
 * `agents/_lib/reserved-sections.ts`'s `SYNTHESIS_RESERVED_HEADINGS` (fail-closed: an unrecognised
 * heading is never treated as droppable).
 */
export const CHATOPS_AGENT_BRIEF_MAX_BYTES = 3_000;

/**
 * FIX 2 (whole-branch review): clamps `agent glossary limit=<n>` on the CHAT surface only, so
 * `truncateBrief`'s forced-fit path above is reached rarely rather than routinely — glossary is
 * the agent most likely to exceed `CHATOPS_AGENT_BRIEF_MAX_BYTES`, since in list mode `## Terms`
 * (a reserved, undroppable-by-default section) IS the entire brief.
 *
 * Deliberately NOT a change to `ipc/agents-rpc.ts`'s `requireGlossaryParams`, which enforces only
 * "a positive integer" and is shared with the IPC and HTTP surfaces — `nimbus glossary
 * limit=5000` from the CLI, or the identical call over `POST /v1/agents/glossary`, is untouched;
 * only a chat-issued command is clamped.
 */
export const CHATOPS_GLOSSARY_LIST_LIMIT_MAX = 20;

/**
 * Clamp `params.limit` down to `CHATOPS_GLOSSARY_LIST_LIMIT_MAX` for a chat-issued `agent
 * glossary ...` command — only when it is otherwise well-formed (a finite integer above the
 * clamp). Any other shape (missing, non-numeric, non-integer, negative) passes through
 * unchanged so `requireGlossaryParams`'s own validation still produces the real error for it;
 * this function's job is narrowing an over-large but valid request, not validating one.
 */
export function clampGlossaryLimitForChat(agent: string, params: unknown): unknown {
  if (agent !== "glossary") return params;
  if (params === null || typeof params !== "object" || Array.isArray(params)) return params;
  const p = params as Record<string, unknown>;
  const limit = p["limit"];
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit <= CHATOPS_GLOSSARY_LIST_LIMIT_MAX
  ) {
    return params;
  }
  return { ...p, limit: CHATOPS_GLOSSARY_LIST_LIMIT_MAX };
}

/** The fixed reply when a ChatOps command reaches a Wave 4 write (type-to-confirm, Phase 9.7 D0a). */
export const CHATOPS_CONFIRM_UNSUPPORTED_REPLY =
  "This action needs a typed confirmation, which this channel cannot collect yet. Run it from the CLI or the desktop.";

/** The fixed reply to a text `approve` on a type-to-confirm card (Phase 9.7 D0c). */
export const CHATOPS_CONFIRM_USE_FORM_REPLY =
  "This action needs the typed confirmation: use the Confirm button on the card.";
