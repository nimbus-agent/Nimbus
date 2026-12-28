// The agent door's half for the tools of a user-registered server (Phase 28 AD5a, D-3 and D-6): the definition
// check around ONE listing, which may start the sandboxed third-party server, and the facts the owner's prompt
// shows for a call. `../agent-door-runtime.ts` builds it once per door and decides when it runs.

import { serviceOf } from "../../../engine/service-of.ts";
import type { UserMcpCallFacts } from "../../../engine/types.ts";
import type { ActionBasis } from "../../../mcp-sink/capture-types.ts";
import { constantTimeStringEqual } from "../../../util/timing-safe-compare.ts";
import { mcpClientToolKey } from "../../lazy-mesh/tool-map.ts";
import {
  getUserMcpConnector,
  USER_MCP_SERVICE_ID_PATTERN,
  userMcpActionParts,
} from "../../user-mcp-store.ts";
import { checkAgentToolDefinition } from "../agent-door-definition.ts";
import { type DoorApproval, getDoorApproval } from "../door-approval-store.ts";
import { DEFINITION_REFUSALS } from "./constants.ts";
import { refusalOfCheck, refused } from "./definition-outcome.ts";
import type {
  AgentDoor,
  AgentDoorDeps,
  DefinitionVerification,
  UserMcpCallBinding,
  UserMcpCallFactsOutcome,
} from "./types.ts";

export function isUserMcpType(actionType: string): boolean {
  return USER_MCP_SERVICE_ID_PATTERN.test(serviceOf(actionType));
}

type UserMcpParts = NonNullable<ReturnType<typeof userMcpActionParts>>;

export type UserMcpDefinitionCheck =
  | { readonly ok: false; readonly verification: DefinitionVerification }
  | {
      readonly ok: true;
      readonly verification: DefinitionVerification;
      readonly approval: DoorApproval;
      /** The listing entry whose hash was compared (so a description shown is the one hashed). */
      readonly entry: unknown;
    };

/** One server's stripped listing; a describe passes a memoising one so a server is listed once per call. */
export type UserMcpLister = NonNullable<AgentDoorDeps["listUserMcpDefinitions"]>;

/** The listed description as text: a description that is not a string reads as empty. */
export const descriptionOf = (entry: unknown): string => {
  const d =
    typeof entry === "object" && entry !== null
      ? (entry as { description?: unknown }).description
      : undefined;
  return typeof d === "string" ? d : "";
};

const stringArray = (json: string): readonly string[] => {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** A JSON array of strings, or `undefined` for anything else (never a silent empty list). */
const strictStringArray = (json: string): readonly string[] | undefined => {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) && v.every((x): x is string => typeof x === "string") ? v : undefined;
  } catch {
    return undefined;
  }
};

/** The user-MCP half of the door; every method reads its facts at the call. */
export interface UserMcpDefinition extends Pick<AgentDoor, "userMcpCallFacts"> {
  checkUserMcpDefinition(
    actionType: string,
    proposedAt: number | undefined,
    lister?: UserMcpLister,
    shown?: UserMcpCallBinding,
  ): Promise<UserMcpDefinitionCheck>;
  verifyUserMcpDefinition(
    actionType: string,
    proposedAt: number | undefined,
    shown: UserMcpCallBinding | undefined,
  ): Promise<DefinitionVerification>;
}

/** `userMcpAgentPolicyAllows` is the door's own policy read, asked again on both sides of a listing. */
export function createUserMcpDefinition(
  deps: Pick<AgentDoorDeps, "db" | "now" | "listUserMcpDefinitions" | "userMcpNetworkNote">,
  userMcpAgentPolicyAllows: () => boolean,
): UserMcpDefinition {
  /**
   * The registration half of every user-MCP check, one row read and nothing else: the server is registered, the proposal is not older
   * than the registration, and, after an answer, it is the registration the prompt showed.
   */
  const registrationStanding = (
    parts: UserMcpParts,
    proposedAt: number | undefined,
    shown: UserMcpCallBinding | undefined,
  ): DefinitionVerification => {
    const registration = getUserMcpConnector(deps.db, parts.serviceId);
    if (registration === null) {
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.notRegistered);
    }
    if (proposedAt !== undefined && proposedAt < registration.created_at) {
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.earlierRegistration);
    }
    if (shown !== undefined && shown.registeredAt !== registration.created_at) {
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.registrationChanged);
    }
    return { ok: true };
  };

  /**
   * The facts a user-MCP definition check needs BEFORE and AFTER a listing, read now: the server is
   * registered (and not registered again after the proposal was made), the owner's approval for
   * this exact (server, tool) pair stands and is not suspended. Synchronous, so the second call
   * (after the listing) cannot be separated from the comparison that follows it.
   */
  const userMcpStanding = (
    parts: UserMcpParts,
    proposedAt: number | undefined,
    shown: UserMcpCallBinding | undefined,
  ): { readonly approval: DoorApproval } | DefinitionVerification => {
    const registered = registrationStanding(parts, proposedAt, shown);
    if (!registered.ok) return registered;
    const approval = getDoorApproval(deps.db, "agent", parts.serviceId, parts.tool);
    if (approval === undefined) {
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.notApproved);
    }
    if (approval.suspendedAt !== null) {
      return refused("ERR_AGENT_TOOL_SUSPENDED", DEFINITION_REFUSALS.suspended);
    }
    // The LIVE policy, on both sides of the listing and again after the owner's answer: a lockoff
    // set while the prompt was open refuses the call. It marks nothing (the tool did not change).
    if (!userMcpAgentPolicyAllows()) {
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.noLongerAllowed);
    }
    // After an answer: the approval must be the one the prompt showed. A re-approval is not a
    // problem with the tool, so it marks nothing and stores no suspension code.
    if (
      shown !== undefined &&
      !constantTimeStringEqual(approval.definitionSha256, shown.definitionSha256)
    ) {
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.reapproved);
    }
    return { approval };
  };

  const failedCheck = (verification: DefinitionVerification): UserMcpDefinitionCheck => ({
    ok: false,
    verification,
  });

  // D-3. The listing may start the sandboxed third-party server, so every refusal that needs no
  // listing comes first. Only a tool the owner approved for agents by name is ever listed.
  const checkUserMcpDefinition = async (
    actionType: string,
    proposedAt: number | undefined,
    lister: UserMcpLister | undefined = deps.listUserMcpDefinitions,
    shown?: UserMcpCallBinding,
  ): Promise<UserMcpDefinitionCheck> => {
    const parts = userMcpActionParts(actionType);
    if (parts === undefined) {
      return failedCheck(
        refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.notApproved),
      );
    }
    const before = userMcpStanding(parts, proposedAt, shown);
    if (!("approval" in before)) return failedCheck(before);
    const listed = await Promise.resolve()
      .then(() => lister?.(parts.serviceId))
      .catch(() => undefined);
    if (listed === undefined) {
      return failedCheck(
        refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.unlisted),
      );
    }
    // The listing awaited: judge the listing against the registration and the approval as they
    // stand now, with no await between that read and the comparison. `missing` and an unlisted
    // server mark nothing and write no row (OR-AD-14); `changed` and `unreadable` mark through the
    // ONE shared helper.
    const after = userMcpStanding(parts, proposedAt, shown);
    if (!("approval" in after)) return failedCheck(after);
    const failed = refusalOfCheck(checkAgentToolDefinition(deps, after.approval, listed));
    if (failed !== undefined) return failedCheck(failed);
    return {
      ok: true,
      verification: { ok: true },
      approval: after.approval,
      entry: listed[mcpClientToolKey(parts.serviceId, parts.tool)],
    };
  };

  const verifyUserMcpDefinition = async (
    actionType: string,
    proposedAt: number | undefined,
    shown: UserMcpCallBinding | undefined,
  ): Promise<DefinitionVerification> => {
    return (await checkUserMcpDefinition(actionType, proposedAt, undefined, shown)).verification;
  };

  // ---- the per-call facts (AD5a, D-6) -----------------------------------------------------------

  const userMcpCallFacts = async (
    actionType: string,
    basis: ActionBasis,
    proposedAt: number,
  ): Promise<UserMcpCallFactsOutcome> => {
    const parts = userMcpActionParts(actionType);
    if (parts === undefined) return { ok: false, detail: DEFINITION_REFUSALS.notApproved };
    // Fail closed on any basis but the one that exists.
    if (basis !== "approved") return { ok: false, detail: DEFINITION_REFUSALS.notApproved };
    // The listing, the check and the description come from ONE pass.
    const checked = await checkUserMcpDefinition(actionType, proposedAt);
    if (!checked.ok) {
      const v = checked.verification;
      return v.ok
        ? { ok: false, detail: DEFINITION_REFUSALS.notApproved }
        : {
            ok: false,
            ...(v.code === "ERR_AGENT_TOOL_SUSPENDED" ? { code: v.code } : {}),
            detail: v.detail,
          };
    }
    const approval: UserMcpCallFacts["approval"] = {
      approvedAt: checked.approval.approvedAt,
      definitionSha256: checked.approval.definitionSha256,
      description: descriptionOf(checked.entry),
    };
    // The registration, read now.
    const registration = getUserMcpConnector(deps.db, parts.serviceId);
    if (registration === null) return { ok: false, detail: DEFINITION_REFUSALS.notRegistered };
    // A proposal queued against an EARLIER registration of this server id (removed and registered
    // again, possibly with another command) is never run against the new code.
    if (proposedAt < registration.created_at) {
      return { ok: false, detail: DEFINITION_REFUSALS.earlierRegistration };
    }
    // I15 (AD5b): the write directories, parsed STRICTLY. A value that is not a JSON array of
    // strings cannot be shown, so the call cannot be asked about (the executors' reader refuses
    // the same value; `'[]'` is a valid empty grant).
    const writePaths = strictStringArray(registration.write_paths_json);
    if (writePaths === undefined) {
      return { ok: false, detail: DEFINITION_REFUSALS.writeUnknown };
    }
    const netHosts = stringArray(registration.net_hosts_json);
    let note: string | undefined;
    try {
      note = netHosts.length === 0 ? undefined : deps.userMcpNetworkNote?.(netHosts);
    } catch {
      note = undefined;
    }
    return {
      ok: true,
      facts: {
        serviceId: parts.serviceId,
        tool: parts.tool,
        registeredAt: registration.created_at,
        readPaths: stringArray(registration.read_paths_json),
        netHosts,
        ...(note === undefined ? {} : { networkNote: note }),
        writePaths,
        approval,
      },
    };
  };

  return { checkUserMcpDefinition, verifyUserMcpDefinition, userMcpCallFacts };
}
