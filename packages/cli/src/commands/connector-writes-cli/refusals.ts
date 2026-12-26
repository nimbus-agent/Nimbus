/** One clear line for each gateway refusal of `nimbus connector writes`. */

import type { ConnectorWritesDeps } from "./deps.ts";

/** Gateway refusals mapped to one clear line each. All exit 2: nothing was changed. */
const REFUSALS: ReadonlyArray<readonly [code: string, message: string]> = [
  ["ERR_CONNECTOR_WRITES_BAD_WAVE", "Refused: --wave must be 2, 3 or 4."],
  [
    "ERR_CONNECTOR_WRITES_UNKNOWN_SERVICE",
    "Refused: that service has no connector writes. Run `nimbus connector writes status` to list the services that do.",
  ],
  [
    "ERR_CONNECTOR_WRITES_POLICY",
    "Refused: your organisation's policy forbids model connector writes (connector_write_model_access).",
  ],
  [
    "did not come from a person",
    "Not enabled: only a person at a terminal can approve this; --yes, scripts and delegates cannot.",
  ],
  ["ERR_CONNECTOR_WRITES_DECLINED", "Not enabled: the approval was declined."],
  [
    "ERR_CONNECTOR_WRITES_AGENT_CLIENT",
    "Refused: approving writes for outside agents needs a terminal or desktop connection.",
  ],
  [
    "ERR_CONNECTOR_WRITES_AGENT_SCOPE",
    "Refused: --door agent takes no directory, cloud or namespace; it uses the ones you approved for the model.",
  ],
  [
    "ERR_CONNECTOR_WRITES_AGENT_UNLISTED",
    "Refused: that connector is not configured or lists no tools; connect it first.",
  ],
  [
    "ERR_CONNECTOR_WRITES_AGENT_NO_MATCH",
    "Refused: no approvable write matches --approve. Run without it to see what can be approved.",
  ],
  [
    "ERR_CONNECTOR_WRITES_AGENT_NOTHING",
    "Refused: nothing of this service can be approved for outside agents now.",
  ],
  ["ERR_CONNECTOR_WRITES_BAD_DOOR", "Refused: --door must be agent or model."],
  [
    "ERR_CONNECTOR_WRITES_BAD_APPROVE",
    "Refused: --approve takes a tool id or a prefix ending in one *, and belongs to --door agent.",
  ],
  [
    "ERR_CONNECTOR_WRITES_AGENT_USER_MCP_WAVE",
    "Refused: a user MCP server has no waves; do not pass --wave.",
  ],
  [
    "ERR_CONNECTOR_WRITES_AGENT_CHANGED",
    "Not enabled: the server was removed or registered again while you were deciding. Nothing was approved.",
  ],
  [
    "ERR_CONNECTOR_WRITES_IAC_UNAVAILABLE",
    "Refused: this gateway cannot check directories, so no Terraform directory can be approved.",
  ],
  [
    "ERR_CONNECTOR_WRITES_K8S_UNAVAILABLE",
    "Refused: this gateway cannot read a kubeconfig, so no Kubernetes namespace can be approved.",
  ],
];

/** The agent door refuses on either lockoff (it needs both capabilities), so its line names both. */
const AGENT_POLICY_REFUSAL =
  "Refused: your organisation's policy forbids connector writes for outside agents (connector_write_model_access or mcp_action).";

/**
 * What a refusal means for a user MCP server (`mcp_<id>`), where it differs from the first-party
 * line: the server is the owner's own registration, its tools are named exactly, and the policy
 * needs `user_mcp_model_access` beside `mcp_action`.
 */
const USER_MCP_REFUSALS: ReadonlyArray<readonly [code: string, message: string]> = [
  [
    "ERR_CONNECTOR_WRITES_AGENT_USER_MCP_WAVE",
    "Refused: a user MCP server has no waves; do not pass --wave.",
  ],
  [
    "ERR_CONNECTOR_WRITES_AGENT_SCOPE",
    "Refused: --door agent takes no directory, cloud or namespace.",
  ],
  [
    "ERR_CONNECTOR_WRITES_BAD_APPROVE",
    "Refused: for a user MCP server --approve takes exact tool names (letters, digits, _ and -; no *).",
  ],
  [
    "ERR_CONNECTOR_WRITES_UNKNOWN_SERVICE",
    "Refused: that user MCP server is not registered. Register it first with `nimbus connector add --mcp`.",
  ],
  [
    "ERR_CONNECTOR_WRITES_POLICY",
    "Refused: your organisation's policy does not let outside agents use user MCP tools (it needs mcp_action and user_mcp_model_access).",
  ],
  [
    "ERR_CONNECTOR_WRITES_AGENT_UNLISTED",
    "Refused: the server could not be started or lists no tools; run `nimbus connector tools <id>` to see why.",
  ],
  [
    "ERR_CONNECTOR_WRITES_AGENT_NO_MATCH",
    "Refused: the server does not list a tool by that name that can be approved now. Run the command without --approve to see its tools.",
  ],
  [
    "ERR_CONNECTOR_WRITES_AGENT_CHANGED",
    "Not enabled: the server was removed or registered again while you were deciding. Nothing was approved.",
  ],
];

/** Where the model door of a user MCP server (I42) differs from {@link USER_MCP_REFUSALS}. */
const USER_MCP_MODEL_REFUSALS: ReadonlyArray<readonly [code: string, message: string]> = [
  [
    "ERR_CONNECTOR_WRITES_MODEL_NOT_GRANTED",
    "Refused: that server is not registered with --model, so your model is offered none of its tools.",
  ],
  [
    "ERR_CONNECTOR_WRITES_POLICY",
    "Refused: your organisation's policy does not let the model use user MCP tools (user_mcp_model_access).",
  ],
  [
    "ERR_CONNECTOR_WRITES_AGENT_CLIENT",
    "Refused: approving a tool for your model needs a terminal or desktop connection.",
  ],
  [
    "ERR_CONNECTOR_WRITES_AGENT_SCOPE",
    "Refused: a user MCP server takes no directory, cloud or namespace.",
  ],
];

export function reportError(
  d: ConnectorWritesDeps,
  e: unknown,
  agentDoor = false,
  userMcp?: "agent" | "model",
): void {
  const message = e instanceof Error ? e.message : String(e);
  if (userMcp !== undefined) {
    const table =
      userMcp === "model" ? [...USER_MCP_MODEL_REFUSALS, ...USER_MCP_REFUSALS] : USER_MCP_REFUSALS;
    const own = table.find(([code]) => message.includes(code));
    if (own !== undefined) {
      d.error(own[1]);
      process.exitCode = 2;
      return;
    }
  }
  if (agentDoor && message.includes("ERR_CONNECTOR_WRITES_POLICY")) {
    d.error(AGENT_POLICY_REFUSAL);
    process.exitCode = 2;
    return;
  }
  const refusal = REFUSALS.find(([code]) => message.includes(code));
  if (refusal !== undefined) {
    d.error(refusal[1]);
    process.exitCode = 2;
    return;
  }
  d.error(message);
  process.exitCode = 1;
}
