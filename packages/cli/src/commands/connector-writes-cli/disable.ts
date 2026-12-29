/** `writes disable <service>`: the model door, or the agent door alone. */

import { isRecord } from "../../lib/json-object.ts";
import {
  type DoorFlag,
  type Parsed,
  takeDoor,
  USER_MCP_ID,
} from "../connector-writes-enable-args.ts";
import type { ConnectorWritesDeps } from "./deps.ts";
import { reportError } from "./refusals.ts";
import { DISABLE_USAGE, usage } from "./usage.ts";

/** `disable <service> [--door agent]`. */
function parseDisableArgs(tail: string[]): Parsed<{ service: string; agent: boolean }> {
  const service = tail[0];
  if (service === undefined || service.startsWith("-")) return { ok: false };
  const rest = tail.slice(1);
  if (rest.length === 0) return { ok: true, value: { service, agent: false } };
  const flags: { door: DoorFlag } = { door: undefined };
  // Only `--door agent` is a door here: a model disable has no door, and `--door model` would send a
  // plain (full) disable that also removes the agent list.
  if (rest.length !== 2 || rest[0] !== "--door" || rest[1] !== "agent" || !takeDoor(flags, rest[1]))
    return { ok: false };
  return { ok: true, value: { service, agent: true } };
}

export async function runDisable(d: ConnectorWritesDeps, tail: string[]): Promise<void> {
  const parsed = parseDisableArgs(tail);
  if (!parsed.ok) {
    usage(d, DISABLE_USAGE);
    return;
  }
  const { service, agent } = parsed.value;
  try {
    const res = await d.call(
      "connector.writesDisable",
      agent ? { service, door: "agent" } : { service },
    );
    const removed = isRecord(res) && res["removed"] === true;
    if (agent) {
      d.log(
        removed
          ? `Agent writes disabled for ${service}.`
          : `Agent writes were not enabled for ${service}.`,
      );
      return;
    }
    if (USER_MCP_ID.test(service)) {
      d.log(
        `${removed ? "Agent approvals removed" : "There were no agent approvals"} for ${service}. This does not change what your own model may use: that is its --model registration.`,
      );
      return;
    }
    d.log(
      removed
        ? `Model writes disabled for ${service}.`
        : `Model writes were not enabled for ${service}.`,
    );
  } catch (e) {
    reportError(d, e, agent, agent && USER_MCP_ID.test(service) ? "agent" : undefined);
  }
}
