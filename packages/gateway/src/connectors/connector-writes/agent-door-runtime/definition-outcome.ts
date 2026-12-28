// How a definition check becomes the door's answer: one place for the first-party and the user-MCP tools.

import type { DefinitionCheck } from "../agent-door-definition.ts";
import { DEFINITION_REFUSALS } from "./constants.ts";
import type { DefinitionVerification } from "./types.ts";

export const refused = (
  code: "ERR_AGENT_TOOL_SUSPENDED" | "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
  detail: string,
): DefinitionVerification => ({ ok: false, code, detail });

/** The refusal a non-`ok` definition check maps to; `undefined` for `ok`. One mapping for both kinds. */
export const refusalOfCheck = (check: DefinitionCheck): DefinitionVerification | undefined => {
  switch (check.kind) {
    case "changed":
    case "unreadable":
      return check.suspension === undefined
        ? refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.changing)
        : refused("ERR_AGENT_TOOL_SUSPENDED", DEFINITION_REFUSALS.suspended);
    case "missing":
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.notListed);
    case "drifted":
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.drifted);
    case "ok":
      return undefined;
  }
};
