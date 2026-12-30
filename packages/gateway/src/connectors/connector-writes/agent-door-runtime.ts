// packages/gateway/src/connectors/connector-writes/agent-door-runtime.ts
// The agent door's runtime (Phase 28 AD3a-2a, D-2; invariant I58): the functions the MCP capture
// gate and the act wiring are given, built over live reads. Since AD3b the verdict is a function of
// the write table and the owner's per-door list ONLY: there is no earlier table to fall back to, so
// a type nothing routes to, or that the owner has not approved by name, is never proposable.
// `createAgentDoor` is built in one place (static D49(a)); `mcp-sink/` cannot import `connectors/`
// (D32(f)), so the gate receives these functions by injection.
//
// EVERY function reads its facts at the call: the shared enablement (V83), the door approval (V97),
// the Terraform directories (V85), the Kubernetes pairs (V86), the Obsidian model approval, the
// credential scopes and the LIVE resolved policy. Nothing is cached, so a change of any of them
// between a submit and an approval is seen by the approval.
//
// `verdict` is synchronous and does no connector I/O. It decides, in this order:
//   1. a user-MCP (`mcp_*`) type: its own steps (AD5a, D-2), see `userMcpVerdict`: unknown for a
//      type that names no server and tool, denied for an unregistered server, `suspended` for a
//      suspended agent approval, `approved` for a tool the owner approved for agents by name while
//      policy allows, else denied (`agent_not_approved`);
//   2. no row routes to the type: `unknown` (or `unroutable` when a row names it);
//   3. the tool's approval is SUSPENDED: `suspended`;
//   4. `agentOffered`: `proposable` with basis `approved` (and `boundInput` for a bound row);
//   5. otherwise `denied` with a fixed class saying which condition failed (`agent_never_offered`
//      for the mail sends and the security triages, which `verifyDefinition` refuses too).
//
// The definition check and the prompt facts for a user-registered server's tool are in
// `agent-door-runtime/user-mcp-definition.ts`, what the door advertises in `agent-door-runtime/describe.ts`;
// both are given this module's own reads and decisions.
import { serviceOf } from "../../engine/service-of.ts";
import { MCP_ACTION_CAPABILITY } from "../../mcp-sink/capture-capability.ts";
import type { ActionBasis, ActionVerdict } from "../../mcp-sink/capture-types.ts";
import type { EnforcedPolicy } from "../../policy/policy-gate.ts";
import { getUserMcpConnector, userMcpActionParts } from "../user-mcp-store.ts";
import {
  type AgentOfferFacts,
  agentDoorPolicyAllows,
  agentDoorRow,
  agentOffered,
  isAgentNeverOffered,
} from "./agent-door.ts";
import { checkAgentToolDefinition } from "./agent-door-definition.ts";
import { AGENT_DENIED_CLASSES, DEFINITION_REFUSALS } from "./agent-door-runtime/constants.ts";
import { refusalOfCheck, refused } from "./agent-door-runtime/definition-outcome.ts";
import { createDescribe } from "./agent-door-runtime/describe.ts";
import type {
  AgentDoor,
  AgentDoorDeps,
  DefinitionVerification,
  UserMcpCallBinding,
} from "./agent-door-runtime/types.ts";
import {
  createUserMcpDefinition,
  isUserMcpType,
} from "./agent-door-runtime/user-mcp-definition.ts";
import { getDoorApproval } from "./door-approval-store.ts";
import {
  getModelWriteEnablement,
  isObsidianWriteGrantApproved,
  OBSIDIAN_APPEND_TOOL_ID,
} from "./enablement-store.ts";
import { getIacGrants } from "./iac-grants.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { getK8sGrants } from "./k8s-grants.ts";
import { beforeReaderMissing, prepareToolMissing } from "./listed-support.ts";
import { isModelOfferableRow } from "./model-offerable.ts";
import {
  CHATOPS_CHANNEL_REFUSAL,
  isChatopsDestinationRow,
  modelWriteRefusal,
} from "./model-write-refusals.ts";
import { scopeAvailable } from "./model-write-source.ts";
import { scopeGatedReason } from "./scope-gated.ts";
import type { ConnectorWriteRow } from "./types.ts";

export {
  DEFINITION_REFUSALS,
  DESCRIBE_NOT_PROPOSABLE_REASON,
  DESCRIBE_UNCHECKED_REASON,
} from "./agent-door-runtime/constants.ts";
export type {
  AgentDoor,
  AgentDoorDeps,
  DefinitionVerification,
  UserMcpCallBinding,
  UserMcpCallFactsOutcome,
} from "./agent-door-runtime/types.ts";

export function createAgentDoor(deps: AgentDoorDeps): AgentDoor {
  const rows = deps.rows ?? CONNECTOR_WRITE_ROWS;

  const livePolicy = (): EnforcedPolicy | undefined => {
    try {
      return deps.enforcedPolicy();
    } catch {
      return undefined;
    }
  };

  const grantedScopes = (): Readonly<Record<string, string | undefined>> | undefined => {
    try {
      return deps.grantedScopes?.();
    } catch {
      return undefined;
    }
  };

  const factsOf = (row: ConnectorWriteRow): AgentOfferFacts => {
    const service = serviceOf(row.actionType);
    const scopes = grantedScopes();
    return {
      enablement: getModelWriteEnablement(deps.db, service),
      approval: getDoorApproval(deps.db, "agent", service, row.toolId),
      enforced: livePolicy(),
      hasWorkdir: safeCount(() => getIacGrants(deps.db).workdirs.length) > 0,
      hasK8sPair: safeCount(() => getK8sGrants(deps.db).length) > 0,
      obsidianModelGrant: isObsidianWriteGrantApproved(deps.db),
      ...(scopes === undefined ? {} : { grantedScopes: scopes }),
      rows,
    };
  };

  /** Why a row is refused: the first failing condition. */
  const deniedClassFor = (row: ConnectorWriteRow, facts: AgentOfferFacts): string => {
    if (isAgentNeverOffered(row.toolId)) return AGENT_DENIED_CLASSES.neverOffered;
    if (!isModelOfferableRow(row)) return AGENT_DENIED_CLASSES.notOfferable;
    if (!agentDoorPolicyAllows(facts.enforced)) return AGENT_DENIED_CLASSES.policy;
    const e = facts.enablement;
    if (e === undefined) return AGENT_DENIED_CLASSES.notEnabled;
    if (row.wave > e.maxWave) return AGENT_DENIED_CLASSES.wave;
    if (facts.approval === undefined) return AGENT_DENIED_CLASSES.notApproved;
    if (
      !scopeAvailable(row, facts.hasWorkdir, facts.hasK8sPair) ||
      scopeGatedReason(row.toolId, facts.grantedScopes) !== undefined ||
      (row.toolId === OBSIDIAN_APPEND_TOOL_ID && !facts.obsidianModelGrant)
    ) {
      return AGENT_DENIED_CLASSES.noScope;
    }
    return AGENT_DENIED_CLASSES.unroutable;
  };

  /**
   * Whether policy lets an owner-approved user-MCP tool reach an agent: `mcp_action` is on AND
   * `user_mcp_model_access` is on (D-10), both from the LIVE resolved policy. Fail closed: an
   * unreadable policy is false. It never reads `--model` (`model_access`): the two grants are
   * independent.
   */
  const userMcpAgentPolicyAllows = (): boolean => {
    const enforced = livePolicy();
    if (enforced === undefined || enforced.capabilitiesDisabled.has(MCP_ACTION_CAPABILITY)) {
      return false;
    }
    try {
      return deps.userMcpPolicy.userMcpModelAccessAllowed();
    } catch {
      return false;
    }
  };

  // D-2, in this order. Database reads only; every fact is read at the call.
  const userMcpVerdict = (actionType: string): ActionVerdict => {
    // 1. The type names a server and a tool the door can mean.
    const parts = userMcpActionParts(actionType);
    if (parts === undefined) return { kind: "unknown" };
    // 2. The server is registered now.
    if (getUserMcpConnector(deps.db, parts.serviceId) === null) {
      return { kind: "denied", class: AGENT_DENIED_CLASSES.userMcpNotRegistered };
    }
    const approval = getDoorApproval(deps.db, "agent", parts.serviceId, parts.tool);
    // 3. A suspended approval is a suspension, even on a `--model` server.
    if (approval !== undefined && approval.suspendedAt !== null) return { kind: "suspended" };
    // 4. Not approved for agents by name: refused. A `--model` grant is the model's, not an agent's.
    if (approval === undefined) return { kind: "denied", class: AGENT_DENIED_CLASSES.notApproved };
    // 5. Approved by name: proposable while policy allows both capabilities (fail closed).
    return userMcpAgentPolicyAllows()
      ? { kind: "proposable", basis: "approved" }
      : { kind: "denied", class: AGENT_DENIED_CLASSES.policy };
  };

  const verdict = (actionType: string): ActionVerdict => {
    // 1. A user-MCP type: its own steps (never a first-party row, never an extension).
    if (isUserMcpType(actionType)) return userMcpVerdict(actionType);
    // 2. No row routes to the type: never proposable (a gateway-internal or unknown type, or a type
    //    several rows share with no tiebreak).
    const row = agentDoorRow(actionType, rows);
    if (row === undefined) {
      const named = rows.some((r) => r.actionType === actionType);
      return named
        ? { kind: "denied", class: AGENT_DENIED_CLASSES.unroutable }
        : { kind: "unknown" };
    }
    const facts = factsOf(row);
    // 3. A suspended approval is a suspension.
    if (facts.approval !== undefined && facts.approval.suspendedAt !== null) {
      return { kind: "suspended" };
    }
    // 4. The owner approved it for agents by name and every condition holds.
    // Only a bound row (a commit, an apply) may queue a payload over the ordinary cap.
    if (agentOffered(row, facts)) {
      return row.bound === undefined
        ? { kind: "proposable", basis: "approved" }
        : { kind: "proposable", basis: "approved", boundInput: true };
    }
    // 5. Refused, with the condition that failed.
    return { kind: "denied", class: deniedClassFor(row, facts) };
  };

  const refusal = (
    actionType: string,
    input: Readonly<Record<string, unknown>>,
    basis: ActionBasis | undefined,
  ): string | undefined => {
    if (basis === undefined) return undefined;
    // No destination rule exists for a tool the gateway does not understand (D-2).
    if (isUserMcpType(actionType)) return undefined;
    return approvedRefusal(actionType, input);
  };

  // The model door's check, with the same live ChatOps bindings and KB config (the shape of
  // `model-write-source.ts` `refusal`). A KB accessor that throws propagates: the gate refuses.
  const approvedRefusal = (
    actionType: string,
    input: Readonly<Record<string, unknown>>,
  ): string | undefined => {
    const row = agentDoorRow(actionType, rows);
    if (row === undefined) return DEFINITION_REFUSALS.notApproved;
    let chatops: EnforcedPolicy["chatops"] | undefined;
    try {
      chatops = deps.enforcedPolicy()?.chatops;
    } catch (err) {
      if (isChatopsDestinationRow(row.toolId)) return CHATOPS_CHANNEL_REFUSAL;
      throw err;
    }
    return modelWriteRefusal(row.toolId, input, {
      chatops,
      kb: deps.tribalKbConfig(),
      index: deps.db,
    });
  };

  const verifyDefinition = async (
    actionType: string,
    proposedAt?: number,
    shown?: UserMcpCallBinding,
  ): Promise<DefinitionVerification> => {
    // A user-MCP type has no write row: its own check (D-3).
    if (isUserMcpType(actionType)) return verifyUserMcpDefinition(actionType, proposedAt, shown);
    const row = agentDoorRow(actionType, rows);
    const service = serviceOf(actionType);
    const approval =
      row === undefined ? undefined : getDoorApproval(deps.db, "agent", service, row.toolId);
    if (row === undefined || approval === undefined || isAgentNeverOffered(row.toolId)) {
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.notApproved);
    }
    if (approval.suspendedAt !== null) {
      return refused("ERR_AGENT_TOOL_SUSPENDED", DEFINITION_REFUSALS.suspended);
    }
    // The LIVE policy, read at every check: a lockoff set while the owner's prompt was open refuses
    // the call after the answer. A policy change is not a problem with the tool: it marks nothing.
    if (!agentDoorPolicyAllows(livePolicy())) {
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.noLongerAllowed);
    }
    // One listing for the service, and the LAST thing a submit does (every other refusal is free of
    // connector I/O). A listing that fails marks nothing.
    const listed = await deps.listServerTools(service).catch(() => undefined);
    return verifyListed(row, service, listed);
  };

  const { checkUserMcpDefinition, userMcpCallFacts, verifyUserMcpDefinition } =
    createUserMcpDefinition(deps, userMcpAgentPolicyAllows);

  // The post-listing half of the definition check, shared by a submit (`verifyDefinition`) and a
  // describe: one function, so a described type has passed exactly what a submit checks. It has NO
  // await inside, so the re-read of the approval and the comparison cannot be separated.
  const verifyListed = (
    row: ConnectorWriteRow,
    service: string,
    listed: Readonly<Record<string, unknown>> | undefined,
  ): DefinitionVerification => {
    if (listed === undefined) {
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.unlisted);
    }
    // The listing awaited: the owner may have removed, suspended or re-approved the tool meanwhile
    // (and this is also the post-answer recheck). Re-read the store, with no await between that read
    // and the comparison, and judge the listing against the row as it stands now.
    const fresh = getDoorApproval(deps.db, "agent", service, row.toolId);
    if (fresh === undefined) {
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.notApproved);
    }
    if (fresh.suspendedAt !== null) {
      return refused("ERR_AGENT_TOOL_SUSPENDED", DEFINITION_REFUSALS.suspended);
    }
    const failed = refusalOfCheck(checkAgentToolDefinition(deps, fresh, listed, row));
    if (failed !== undefined) return failed;
    // Spec 5.4 and I54: a Wave 4 write needs its current-state reader (and a bound write its
    // prepare tool) in the listing, as the model door requires before it offers the row.
    if (
      row.wave === 4 &&
      (beforeReaderMissing(row, service, listed) || prepareToolMissing(row, service, listed))
    ) {
      return refused("ERR_CAPTURE_ACTION_NOT_PROPOSABLE", DEFINITION_REFUSALS.support);
    }
    return { ok: true };
  };

  const { acceptedTypes, describe } = createDescribe(deps, rows, {
    verdict,
    userMcpVerdict,
    checkUserMcpDefinition,
    verifyListed,
  });

  return { verdict, refusal, verifyDefinition, userMcpCallFacts, acceptedTypes, describe };
}

function safeCount(read: () => number): number {
  try {
    return read();
  } catch {
    return 0;
  }
}
