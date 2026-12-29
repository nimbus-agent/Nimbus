/** The consent text for approving a user MCP server's tools, for outside agents (I58) or the model (I42). */
import { escapeUnverifiedLine } from "../../engine/proposer-block.ts";
import { userMcpWriteLines } from "../../engine/user-mcp-write-lines.ts";
import { stringArrayOrUndefined } from "../../util/json-values.ts";
import { AGENT_STATE_TEXT, SHA12 } from "./enable-prompt-shared.ts";

/** The fixed sentences of a user-MCP agent enable (AD5a, D-4): what the owner is and is not told. */
export const USER_MCP_ENABLE_FIXED_LINES = [
  "Every call is still approved by you, one at a time, and shows the exact input.",
  "A changed definition suspends the tool until you approve it by name again.",
  "The hash covers what the server lists, not what the code does.",
  "Approvals are removed when the server is removed.",
  "An agent holding its own credentials can act without Nimbus.",
] as const;

/** The same for the owner's own model (I42). */
export const USER_MCP_MODEL_ENABLE_FIXED_LINES = [
  "Every call is still approved by you, one at a time, and shows the exact input.",
  "A tool that is new, or whose definition changes, is withheld until you approve it by name.",
  "The hash covers what the server lists, not what the code does.",
  "Approvals are removed when the server is removed.",
] as const;

const USER_MCP_TOOL_STATE_TEXT: Readonly<Record<string, string>> = AGENT_STATE_TEXT;

/** At most this many reach lines of each kind are printed before "and N more". */
const USER_MCP_REACH_LINES_MAX = 20;

/** A count the prompt can state: a whole number above zero. */
function isPositiveCount(v: unknown): v is number {
  return Number.isSafeInteger(v) && Number(v) > 0;
}

function reachLines(label: string, values: readonly string[]): string[] {
  if (values.length === 0) return [`  ${label}: none`];
  const lines = values
    .slice(0, USER_MCP_REACH_LINES_MAX)
    .map((v) => `  ${label}: ${escapeUnverifiedLine(v)}`);
  if (values.length > USER_MCP_REACH_LINES_MAX) {
    lines.push(`  ${label}: and ${values.length - USER_MCP_REACH_LINES_MAX} more`);
  }
  return lines;
}

/** The prompt lines for one tool, or `undefined` when its entry is not well formed. */
function userMcpToolLine(w: unknown, door: "agent" | "model"): string[] | undefined {
  if (typeof w !== "object" || w === null) return undefined;
  const r = w as Record<string, unknown>;
  if (
    typeof r["toolId"] !== "string" ||
    typeof r["state"] !== "string" ||
    !Object.hasOwn(USER_MCP_TOOL_STATE_TEXT, r["state"]) ||
    typeof r["sha12"] !== "string" ||
    !SHA12.test(r["sha12"]) ||
    typeof r["description"] !== "string"
  ) {
    return undefined;
  }
  // The model door shows the input schema too: a change may be in nothing else.
  const schema = r["inputSchema"];
  if (door === "model" ? typeof schema !== "string" : schema !== undefined) return undefined;
  return [
    `  ${escapeUnverifiedLine(r["toolId"])}  ${USER_MCP_TOOL_STATE_TEXT[r["state"]]}  ${r["sha12"]}`,
    `    the server's own text, UNVERIFIED: "${escapeUnverifiedLine(r["description"])}"`,
    ...(typeof schema === "string"
      ? [`    its input schema, UNVERIFIED: ${escapeUnverifiedLine(schema)}`]
      : []),
  ];
}

/** A well-formed enable payload; the tool entries are still to be read. */
interface EnablePayload {
  readonly door: "agent" | "model";
  readonly alsoPins: number | undefined;
  readonly service: string;
  readonly registeredAt: number;
  readonly readPaths: readonly string[];
  readonly netHosts: readonly string[];
  readonly writePaths: readonly string[];
  readonly writePlatform: string | undefined;
  readonly modelAccess: boolean;
  readonly tools: readonly unknown[];
  readonly note: string | undefined;
}

/** `undefined` when any part of the payload is not what the handler builds. */
function readEnablePayload(payload: Record<string, unknown>): EnablePayload | undefined {
  const door = payload["door"];
  const service = payload["service"];
  const alsoPins = payload["alsoPins"];
  const registeredAt = payload["registeredAt"];
  const readPaths = stringArrayOrUndefined(payload["readPaths"]);
  const netHosts = stringArrayOrUndefined(payload["netHosts"]);
  const tools = payload["tools"];
  const note = payload["networkNote"];
  // I15 (AD5b): the server's write directories. Absent means none (the payload of a server with no
  // write directory is exactly what it was); present, it must be the shape the handler builds.
  const writeRaw = payload["writePaths"];
  const writePaths = writeRaw === undefined ? [] : stringArrayOrUndefined(writeRaw);
  const writePlatform = payload["writePlatform"];
  if (
    (door !== "agent" && door !== "model") ||
    (alsoPins !== undefined && (door !== "model" || !isPositiveCount(alsoPins))) ||
    writePaths === undefined ||
    (writePaths.length > 0 && typeof writePlatform !== "string") ||
    typeof service !== "string" ||
    typeof registeredAt !== "number" ||
    !Number.isFinite(registeredAt) ||
    readPaths === undefined ||
    netHosts === undefined ||
    typeof payload["modelAccess"] !== "boolean" ||
    !Array.isArray(tools) ||
    tools.length === 0 ||
    (note !== undefined && typeof note !== "string")
  ) {
    return undefined;
  }
  return {
    door,
    alsoPins,
    service,
    registeredAt,
    readPaths,
    netHosts,
    writePaths,
    writePlatform: typeof writePlatform === "string" ? writePlatform : undefined,
    modelAccess: payload["modelAccess"],
    tools,
    note,
  };
}

/**
 * The consent text of an enable, for either door, of a user-registered MCP server: the server and its
 * sandbox reach (third-party code the owner registered), then one entry per tool with its state, the
 * first twelve hex characters of the definition hash and the server's own description (escaped,
 * marked as the server's text), then the fixed sentences. `undefined` when the payload is malformed.
 */
export function userMcpEnablePromptLines(payload: Record<string, unknown>): string[] | undefined {
  const read = readEnablePayload(payload);
  if (read === undefined) return undefined;
  const { door, alsoPins, service, registeredAt, readPaths, netHosts } = read;
  const { writePaths, writePlatform, modelAccess, tools, note } = read;
  const lines = [
    `Service: ${escapeUnverifiedLine(service)}`,
    door === "agent" ? "Door: outside agents (MCP)" : "Door: your own model (--model)",
    `Third-party code you registered on ${new Date(registeredAt).toISOString()}`,
    "Sandbox reach:",
    ...reachLines("read", readPaths),
    ...reachLines("net", netHosts),
  ];
  if (note !== undefined) lines.push(`  net note: ${escapeUnverifiedLine(note)}`);
  if (writePaths.length === 0) lines.push("  write: none beyond its own sandbox directory");
  else lines.push(...userMcpWriteLines(writePaths, String(writePlatform)));
  if (door === "agent") {
    lines.push(
      `Also registered for your own model (--model, a separate grant): ${modelAccess ? "yes" : "no"}`,
    );
  }
  lines.push(
    `Tools to approve for ${door === "agent" ? "outside agents" : "your own model"} (exact names, first 12 characters of each definition hash):`,
  );
  for (const t of tools) {
    const tl = userMcpToolLine(t, door);
    if (tl === undefined) return undefined;
    lines.push(...tl);
  }
  if (alsoPins !== undefined) {
    lines.push(
      `Also approved as listed now: the server's ${String(alsoPins)} other tools (the model has not used this server yet).`,
    );
  }
  lines.push(
    "",
    ...(door === "agent" ? USER_MCP_ENABLE_FIXED_LINES : USER_MCP_MODEL_ENABLE_FIXED_LINES),
  );
  return lines;
}
