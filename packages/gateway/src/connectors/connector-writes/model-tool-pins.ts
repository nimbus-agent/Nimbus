// packages/gateway/src/connectors/connector-writes/model-tool-pins.ts
// The pinned tool definitions of `--model` user MCP servers (I42): the model is offered a tool of an
// `mcp_*` server only while its listed definition is the one that was pinned. The pins are the rows
// of the approval table whose door is `model`; they are never an agent's approval, nor the reverse.
//
//   - first listing (the server has no pin): every tool is pinned as listed and offered. The owner
//     has just approved the server for the model. A server that answered with no tool is pinned as
//     empty, so what it lists later is new; one that could not be listed is not pinned at all.
//   - a changed definition: the pin is suspended, stickily, with one audit row; not offered.
//   - a tool that is new on a pinned server: not offered, or a rename would avoid the rule above.
//   - a tool whose name the model can never be offered (`userMcpModelToolName`): not looked at.
//   - a tool that is no longer listed: nothing happens; it is offered again if it returns unchanged.
//
// `nimbus connector writes enable mcp_<id> --door model --approve <tool>` pins a tool again.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { dbTransaction } from "../../db/write.ts";

import { readListedJsonSchema, userMcpModelToolName } from "../../engine/user-mcp-agent-tools.ts";
import { canonicalJson } from "../../util/canonical-json.ts";
import { constantTimeStringEqual } from "../../util/timing-safe-compare.ts";
import type { LazyMeshToolMap } from "../lazy-mesh/tool-map.ts";
import { getUserMcpConnector } from "../user-mcp-store.ts";
import { recordDoorSuspension } from "./agent-door-definition.ts";
import {
  type DoorApproval,
  doorHasRows,
  listDoorApprovals,
  markDoorListedEmpty,
  upsertDoorApprovals,
} from "./door-approval-store.ts";

type Listing = Readonly<Record<string, unknown>>;

/**
 * The hash of what the model can be shown of a listed tool. Unlike the agent door's
 * `definitionSha256` it always exists: the model is offered a tool whose schema cannot be read (as an
 * open object) and one whose description is not a string (as none), so each of those hashes as `null`.
 */
export function modelDefinitionSha256(tool: string, listed: unknown): string {
  const entry =
    typeof listed === "object" && listed !== null ? (listed as Record<string, unknown>) : {};
  const description = typeof entry["description"] === "string" ? entry["description"] : null;
  const inputSchema = readListedJsonSchema(entry["inputSchema"]) ?? null;
  return createHash("sha256")
    .update(canonicalJson({ tool, description, inputSchema }))
    .digest("hex");
}

/** `unpinned`: the server has no pin yet, so its next listing for the model pins the tool. */
export type ModelToolState = "offered" | "unpinned" | "new" | "changed";

export interface ModelToolView {
  readonly tool: string;
  readonly key: string;
  readonly sha256: string;
  readonly state: ModelToolState;
  readonly pin: DoorApproval | undefined;
}

function stateOf(pin: DoorApproval | undefined, sha: string, anyPin: boolean): ModelToolState {
  if (!anyPin) return "unpinned";
  if (pin === undefined) return "new";
  return pin.suspendedAt === null && constantTimeStringEqual(pin.definitionSha256, sha)
    ? "offered"
    : "changed";
}

/** The pins of one server. `pinned` is also true for a server that was pinned while it had no tool. */
export interface ModelPins {
  readonly pinned: boolean;
  readonly rows: readonly DoorApproval[];
}

export function readModelPins(db: Database, serviceId: string): ModelPins {
  return {
    pinned: doorHasRows(db, "model", serviceId),
    rows: listDoorApprovals(db, "model", serviceId),
  };
}

/** How each tool of one listing stands against the pins. Pure: it writes nothing. */
export function classifyModelTools(
  pins: ModelPins,
  serviceId: string,
  listing: Listing,
): ModelToolView[] {
  const byTool = new Map(pins.rows.map((p) => [p.toolId, p]));
  const prefix = `${serviceId}_`;
  return Object.entries(listing)
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, entry]) => ({ key, entry, tool: key.slice(prefix.length) }))
    .filter(({ tool }) => userMcpModelToolName(serviceId, tool) !== undefined)
    .map(({ key, entry, tool }) => {
      const sha256 = modelDefinitionSha256(tool, entry);
      const pin = byTool.get(tool);
      return { tool, key, sha256, pin, state: stateOf(pin, sha256, pins.pinned) };
    });
}

export interface ModelToolPinDeps {
  readonly db: Database;
  readonly now: () => number;
  /** Called with the tools this listing withholds; empty when it withholds none. */
  readonly onWithheld: (serviceId: string, tools: readonly ModelToolView[]) => void;
}

/**
 * The listing without the tools the model may not be offered. `registeredAt` was read BEFORE the
 * listing: one that belongs to a server removed or registered again since is dropped whole
 * (`undefined`), or it would become the new server's first listing. Everything after the listing is
 * one synchronous transaction, so of two turns listing a new server the second is compared with the
 * first one's pins. The server must have GIVEN this listing: an empty one is pinned as empty, and a
 * server that could not be started lists nothing too.
 */
export function offerPinnedTools(
  deps: ModelToolPinDeps,
  serviceId: string,
  registeredAt: number,
  listing: LazyMeshToolMap,
): LazyMeshToolMap | undefined {
  const views = dbTransaction(deps.db, (): ModelToolView[] | undefined => {
    const server = getUserMcpConnector(deps.db, serviceId);
    if (server?.created_at !== registeredAt || server.model_access !== 1) return undefined;
    const pins = readModelPins(deps.db, serviceId);
    const seen = classifyModelTools(pins, serviceId, listing);
    const first = seen.filter((v) => v.state === "unpinned");
    if (first.length > 0) {
      upsertDoorApprovals(deps.db, "model", serviceId, first.map(pinOf), deps.now());
    } else if (!pins.pinned) {
      markDoorListedEmpty(deps.db, "model", serviceId, deps.now());
    }
    for (const v of seen) {
      if (v.state === "changed" && v.pin?.suspendedAt === null) {
        recordDoorSuspension(deps, v.pin, { sha: v.sha256 });
      }
    }
    return seen;
  });
  if (views === undefined) return undefined;
  const withheld = views.filter((v) => v.state === "new" || v.state === "changed");
  deps.onWithheld(serviceId, withheld);
  if (withheld.length === 0) return listing;
  const hidden = new Set(withheld.map((v) => v.key));
  return Object.fromEntries(Object.entries(listing).filter(([key]) => !hidden.has(key)));
}

export function pinOf(v: ModelToolView): { toolId: string; definitionSha256: string } {
  return { toolId: v.tool, definitionSha256: v.sha256 };
}
