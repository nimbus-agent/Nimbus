// What the agent door advertises (Phase 28 AD3a-2b): the accepted types of `capture.status` and the entries of
// `capture.describe`. It decides nothing: the verdict and the definition checks are the door's own, passed in,
// so a described type has passed exactly what a submit checks.

import { serviceOf } from "../../../engine/service-of.ts";
import {
  describeOwnerCodeTool,
  offeredInputJsonSchema,
} from "../../../engine/user-mcp-agent-tools.ts";
import type { ActionDescription, ActionVerdict } from "../../../mcp-sink/capture-types.ts";
import { mcpClientToolKey } from "../../lazy-mesh/tool-map.ts";
import { USER_MCP_SERVICE_ID_PATTERN, userMcpActionParts } from "../../user-mcp-store.ts";
import { agentDoorRow } from "../agent-door.ts";
import { type DescribeScope, describeApprovedWrite } from "../agent-door-describe.ts";
import { getDoorApproval, listDoorApprovals } from "../door-approval-store.ts";
import { getIacGrants } from "../iac-grants.ts";
import { getK8sGrants } from "../k8s-grants.ts";
import type { ConnectorWriteRow } from "../types.ts";
import {
  ACCEPTED_TYPES_MAX,
  DEFINITION_REFUSALS,
  DESCRIBE_NOT_PROPOSABLE_REASON,
  DESCRIBE_UNCHECKED_REASON,
} from "./constants.ts";
import type { AgentDoor, AgentDoorDeps, DefinitionVerification } from "./types.ts";
import {
  descriptionOf,
  isUserMcpType,
  type UserMcpDefinition,
  type UserMcpLister,
} from "./user-mcp-definition.ts";

/** The door's own decisions, which a describe repeats and never replaces. */
interface DoorDecisions extends Pick<UserMcpDefinition, "checkUserMcpDefinition"> {
  verdict(actionType: string): ActionVerdict;
  userMcpVerdict(actionType: string): ActionVerdict;
  verifyListed(
    row: ConnectorWriteRow,
    service: string,
    listed: Readonly<Record<string, unknown>> | undefined,
  ): DefinitionVerification;
}

/** What one call has already learned: a service's configured-ness and its one listing. */
interface DescribeCall {
  readonly configured: Map<string, boolean>;
  readonly listings: Map<string, Readonly<Record<string, unknown>> | undefined>;
  /** A user-MCP server's stripped listing, taken once per call (AD5a). */
  readonly userListings: Map<string, Promise<Readonly<Record<string, unknown>> | undefined>>;
}

export function createDescribe(
  deps: Pick<
    AgentDoorDeps,
    "db" | "isServiceConfigured" | "listServerTools" | "listUserMcpDefinitions"
  >,
  rows: readonly ConnectorWriteRow[],
  { verdict, userMcpVerdict, checkUserMcpDefinition, verifyListed }: DoorDecisions,
): Pick<AgentDoor, "acceptedTypes" | "describe"> {
  /** A configured-ness check that throws (synchronously or not) reads as "not configured". */
  const configuredOrFalse = async (service: string): Promise<boolean> => {
    try {
      return await deps.isServiceConfigured(service);
    } catch {
      return false;
    }
  };

  /**
   * Every first-party type of a configured service whose verdict is `proposable` or `suspended`,
   * sorted. Sequential on purpose: a configured-ness check is a Vault read (a `secret-tool` spawn
   * on Linux).
   */
  const configuredTypes = async (): Promise<
    readonly { readonly type: string; readonly verdict: ActionVerdict }[]
  > => {
    const types = new Set<string>(rows.map((r) => r.actionType));
    const out: { type: string; verdict: ActionVerdict }[] = [];
    const configured = new Map<string, boolean>();
    for (const type of [...types].sort((a, b) => a.localeCompare(b))) {
      // Fail closed per type: a read that throws omits the type, never fails the listing.
      let v: ActionVerdict;
      try {
        v = verdict(type);
      } catch {
        continue;
      }
      if (v.kind !== "proposable" && v.kind !== "suspended") continue;
      const service = serviceOf(type);
      if (!configured.has(service)) {
        configured.set(service, await configuredOrFalse(service)); // NOSONAR S9382: each check is a Vault read
      }
      if (configured.get(service) === true) out.push({ type, verdict: v });
    }
    return out;
  };

  /**
   * Every user-MCP tool the owner approved for agents by name, with the verdict now (database reads
   * only): `proposable` (approved) or `suspended`. A tool whose server is gone or whose policy
   * refuses is omitted. Never lists a server.
   */
  const approvedUserMcpTypes = (): ReadonlyArray<{ type: string; verdict: ActionVerdict }> => {
    const out: Array<{ type: string; verdict: ActionVerdict }> = [];
    for (const a of safeList(() => listDoorApprovals(deps.db, "agent"))) {
      if (!USER_MCP_SERVICE_ID_PATTERN.test(a.service)) continue;
      const type = `${a.service}.${a.toolId}`;
      let v: ActionVerdict;
      try {
        v = userMcpVerdict(type);
      } catch {
        continue;
      }
      if (v.kind === "suspended" || (v.kind === "proposable" && v.basis === "approved")) {
        out.push({ type, verdict: v });
      }
    }
    return out;
  };

  const acceptedTypes = async (): Promise<readonly string[]> => {
    const out = (await configuredTypes())
      .filter((t) => t.verdict.kind === "proposable")
      .map((t) => t.type);
    out.push(
      ...approvedUserMcpTypes()
        .filter((t) => t.verdict.kind === "proposable")
        .map((t) => t.type),
    );
    return out.toSorted((a, b) => a.localeCompare(b)).slice(0, ACCEPTED_TYPES_MAX);
  };

  // ---- describe (AD3a-2b) ------------------------------------------------------------------------

  /** The approved Terraform directories and Kubernetes pairs, each read at the call; none on a throw. */
  const describeScope = (): DescribeScope => ({
    workdirs: safeList(() => getIacGrants(deps.db).workdirs),
    k8sPairs: safeList(() => getK8sGrants(deps.db)),
  });

  /** The summary line of an approved row: its wave, whether the owner types a confirmation, whether it is bound. */
  const approvedSummary = (
    type: string,
    row: ConnectorWriteRow,
  ): Extract<ActionDescription, { state: "approved" }> => ({
    actionType: type,
    state: "approved",
    wave: row.wave,
    typedConfirm: row.confirm !== undefined,
    bound: row.bound !== undefined,
  });

  /** A user-MCP tool in the summary: no waves, no typed confirmation, nothing bound (AD5a). */
  const userMcpSummary = (type: string, v: ActionVerdict): ActionDescription =>
    v.kind === "suspended"
      ? { actionType: type, state: "suspended", reason: DEFINITION_REFUSALS.suspended }
      : { actionType: type, state: "approved", wave: null, typedConfirm: false, bound: false };

  /** A suspended type, or an approved one in the summary (no description, no schema). */
  const summaryEntry = (type: string, v: ActionVerdict): ActionDescription => {
    if (v.kind === "suspended") {
      return { actionType: type, state: "suspended", reason: DEFINITION_REFUSALS.suspended };
    }
    const row =
      v.kind === "proposable" && v.basis === "approved" ? agentDoorRow(type, rows) : undefined;
    return row === undefined
      ? { actionType: type, state: "not_proposable", reason: DESCRIBE_NOT_PROPOSABLE_REASON }
      : approvedSummary(type, row);
  };

  /** The summary: database and Vault reads only, never a listing. */
  const describeSummary = async (): Promise<readonly ActionDescription[]> => {
    const entries = (await configuredTypes()).map((t) => summaryEntry(t.type, t.verdict));
    for (const t of approvedUserMcpTypes()) entries.push(userMcpSummary(t.type, t.verdict));
    return entries
      .toSorted((a, b) => a.actionType.localeCompare(b.actionType))
      .slice(0, ACCEPTED_TYPES_MAX);
  };

  /**
   * A tool of a user-registered server, described only after the SAME definition check a submit
   * runs passes in this call (D-8, OR-AD-25). An unapproved, suspended or unregistered tool
   * is answered from database reads alone: no listing, no description, no schema, no server started.
   */
  const describeUserMcp = async (type: string, call: DescribeCall): Promise<ActionDescription> => {
    const v = userMcpVerdict(type);
    if (v.kind === "suspended") {
      return { actionType: type, state: "suspended", reason: DEFINITION_REFUSALS.suspended };
    }
    if (v.kind !== "proposable") {
      return { actionType: type, state: "not_proposable", reason: DESCRIBE_NOT_PROPOSABLE_REASON };
    }
    const parts = userMcpActionParts(type);
    if (parts === undefined) {
      return { actionType: type, state: "not_proposable", reason: DESCRIBE_NOT_PROPOSABLE_REASON };
    }
    const lister: UserMcpLister = (serviceId) => {
      const known = call.userListings.get(serviceId);
      if (known !== undefined) return known;
      const fresh = Promise.resolve()
        .then(() => deps.listUserMcpDefinitions?.(serviceId))
        .catch(() => undefined);
      call.userListings.set(serviceId, fresh);
      return fresh;
    };
    const checked = await checkUserMcpDefinition(type, undefined, lister);
    if (!checked.ok) {
      const c = checked.verification;
      return {
        actionType: type,
        state: !c.ok && c.code === "ERR_AGENT_TOOL_SUSPENDED" ? "suspended" : "unavailable",
        reason: c.ok ? DESCRIBE_UNCHECKED_REASON : c.detail,
      };
    }
    const entrySchema =
      typeof checked.entry === "object" && checked.entry !== null
        ? (checked.entry as Record<string, unknown>)["inputSchema"]
        : undefined;
    return {
      actionType: type,
      state: "approved",
      wave: null,
      typedConfirm: false,
      bound: false,
      description: describeOwnerCodeTool(parts.serviceId, descriptionOf(checked.entry)),
      inputSchema: offeredInputJsonSchema(entrySchema),
    };
  };

  const describeApproved = async (type: string, call: DescribeCall): Promise<ActionDescription> => {
    const row = agentDoorRow(type, rows);
    const service = serviceOf(type);
    const approval =
      row === undefined ? undefined : getDoorApproval(deps.db, "agent", service, row.toolId);
    if (row === undefined || approval === undefined) {
      return { actionType: type, state: "unavailable", reason: DEFINITION_REFUSALS.notApproved };
    }
    if (approval.suspendedAt !== null) {
      return { actionType: type, state: "suspended", reason: DEFINITION_REFUSALS.suspended };
    }
    if (!call.listings.has(service)) {
      call.listings.set(service, await deps.listServerTools(service).catch(() => undefined)); // NOSONAR S9382: one listing per service
    }
    const listed = call.listings.get(service);
    const verified = verifyListed(row, service, listed);
    if (!verified.ok) {
      return {
        actionType: type,
        state: verified.code === "ERR_AGENT_TOOL_SUSPENDED" ? "suspended" : "unavailable",
        reason: verified.detail,
      };
    }
    const entry = listed?.[mcpClientToolKey(service, row.toolId)];
    return { ...approvedSummary(type, row), ...describeApprovedWrite(row, entry, describeScope()) };
  };

  const describeOne = async (type: string, call: DescribeCall): Promise<ActionDescription> => {
    // 1. A user-registered server's tool (AD5a): its own steps; only an approved, unsuspended tool
    //    ever lists, and so starts, its server.
    if (isUserMcpType(type)) return describeUserMcp(type, call);
    // 2. The verdict, from database reads only.
    const v = verdict(type);
    if (v.kind !== "proposable" && v.kind !== "suspended") {
      return { actionType: type, state: "not_proposable", reason: DESCRIBE_NOT_PROPOSABLE_REASON };
    }
    // 3. The service is configured on this machine (the submit path's step 5b).
    const service = serviceOf(type);
    if (!call.configured.has(service)) {
      call.configured.set(service, await deps.isServiceConfigured(service)); // NOSONAR S9382: a Vault read per service
    }
    if (call.configured.get(service) !== true) {
      return {
        actionType: type,
        state: "unavailable",
        reason: `${service} is not configured on this machine`,
      };
    }
    // A suspended type is reported only for a configured service, as the summary lists it.
    if (v.kind === "suspended") return summaryEntry(type, v);
    // 4. An approved type: listed once per service and judged by the submit path's own check.
    return describeApproved(type, call);
  };

  const describe = async (
    actionTypes: readonly string[] | undefined,
  ): Promise<readonly ActionDescription[]> => {
    if (actionTypes === undefined) return describeSummary();
    const call: DescribeCall = {
      configured: new Map(),
      listings: new Map(),
      userListings: new Map(),
    };
    const out: ActionDescription[] = [];
    // Sequential, in request order: one listing per service, and a stable reply order.
    // A check that throws (a failed audit append, a Vault read, a listing) is that one type's
    // `unavailable` with a fixed text: no error text reaches the agent, and the other types go on.
    for (const type of new Set(actionTypes)) {
      try {
        out.push(await describeOne(type, call)); // NOSONAR S9382
      } catch {
        out.push({ actionType: type, state: "unavailable", reason: DESCRIBE_UNCHECKED_REASON });
      }
    }
    return out;
  };

  return { acceptedTypes, describe };
}

function safeList<T>(read: () => readonly T[]): readonly T[] {
  try {
    return read();
  } catch {
    return [];
  }
}
