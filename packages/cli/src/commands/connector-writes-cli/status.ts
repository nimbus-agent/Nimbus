/** `writes status`: what is enabled for the model, what outside agents may propose, and the policy. */

import { isRecord } from "../../lib/json-object.ts";
import { stripControl } from "../captures-format.ts";
import type { ConnectorWritesDeps } from "./deps.ts";
import { reportError } from "./refusals.ts";
import { STATUS_USAGE, usage } from "./usage.ts";

interface StatusRow {
  service: string;
  enabled: boolean;
  maxWave?: number;
  writes: number;
  offerable?: number;
  awaitingApproval?: number;
  notOffered?: Array<{ toolId?: string; reason?: string }>;
  iacGrants?: { workdirs?: string[]; clouds?: string[]; regions?: string[]; net?: string[] };
  k8sGrants?: Array<{
    context?: string;
    namespace?: string;
    server?: string;
    credentialForm?: string;
  }>;
}

/**
 * `, <n> awaiting approval` when an enabled service has writes offerable now that the owner has not
 * approved by name (an opt-in from before they were offerable): re-enabling approves them.
 */
function awaitingSuffix(row: StatusRow): string {
  const n = row.awaitingApproval;
  return typeof n === "number" && n > 0 ? `, ${String(n)} awaiting approval` : "";
}

/** `status` for `iac`: what the owner approved, one line per kind. */
function logIacGrants(d: ConnectorWritesDeps, row: StatusRow): void {
  const g = row.iacGrants ?? {};
  const list = (v: string[] | undefined): string =>
    v === undefined || v.length === 0 ? "(none)" : v.join(", ");
  d.log(`  directories: ${list(g.workdirs)}`);
  d.log(`  clouds: ${list(g.clouds)}`);
  d.log(`  regions: ${list(g.regions)}`);
  d.log(`  extra hosts: ${list(g.net)}`);
}

/** `status` for `kubernetes`: one line per approved (context, namespace). */
function logK8sGrants(d: ConnectorWritesDeps, row: StatusRow): void {
  const grants = row.k8sGrants ?? [];
  if (grants.length === 0) d.log("  namespaces: (none)");
  for (const g of grants) {
    d.log(
      `  ${String(g.context)}: ${String(g.namespace)}  (${String(g.server)}, ${String(g.credentialForm)})`,
    );
  }
}

interface AgentSuspended {
  toolId?: unknown;
  approvedAt?: unknown;
  approvedSha12?: unknown;
  nowSha12?: unknown;
  reason?: unknown;
}

interface AgentServiceStatus {
  service: string;
  userMcp?: unknown;
  approved?: unknown;
  suspended?: AgentSuspended[];
  notListed?: unknown;
  unverified?: unknown;
}

interface AgentStatus {
  policyAllows?: boolean;
  hint?: unknown;
  checked?: unknown;
  lockedOff?: unknown;
  services?: AgentServiceStatus[];
}

function dayOf(ms: unknown): string {
  return typeof ms === "number" && Number.isFinite(ms)
    ? new Date(ms).toISOString().slice(0, 10)
    : "an unknown date";
}

/** One suspended tool: what changed since the approval, with both hash prefixes when there are two. */
function suspendedLine(t: AgentSuspended): string {
  const id = stripControl(String(t.toolId));
  const approved = stripControl(String(t.approvedSha12));
  const day = dayOf(t.approvedAt);
  if (typeof t.nowSha12 === "string") {
    return `  suspended: ${id} definition changed since approved ${day} (approved ${approved}, now ${stripControl(t.nowSha12)})`;
  }
  const why = typeof t.reason === "string" ? stripControl(t.reason) : "no longer listed";
  return `  suspended: ${id} ${why} since approved ${day} (approved ${approved})`;
}

/** The agent door's lines under a service's model line: the count, then each suspended tool. */
function logAgentRow(d: ConnectorWritesDeps, a: AgentServiceStatus | undefined): void {
  if (a === undefined) return;
  const unverified =
    typeof a.unverified === "string" ? ` (unverified: ${stripControl(a.unverified)})` : "";
  d.log(`  agents: ${String(a.approved)} approved${unverified}`);
  for (const t of a.suspended ?? []) d.log(suspendedLine(t));
  if (Array.isArray(a.notListed) && a.notListed.length > 0) {
    d.log(`  not listed now: ${a.notListed.map((t) => stripControl(String(t))).join(", ")}`);
  }
}

/**
 * The model section's line. A service that is enabled (its wave is shared with the agent door) but
 * has nothing offerable to the model says so, instead of `enabled ... 0 offerable now`. The reply
 * carries only the count of approved writes that also pass the scope check, so the wording claims
 * no more than that (approvals can exist while it is zero); the line is unchanged otherwise.
 */
function modelLine(row: StatusRow, width: number): string {
  const name = row.service.padEnd(width);
  if (!row.enabled) return `${name}  off`;
  const wave = String(row.maxWave);
  const writes = String(row.writes);
  const offerable = row.offerable ?? 0;
  if (offerable === 0) {
    return `${name}  shared wave ${wave}  ${writes} writes, 0 offerable to the model now${awaitingSuffix(row)}`;
  }
  return `${name}  enabled  wave ${wave}  ${writes} writes, ${String(offerable)} offerable now${awaitingSuffix(row)}`;
}

/** One service's `status` line, its not-offered writes and its iac or kubernetes grants. */
function logStatusRow(
  d: ConnectorWritesDeps,
  row: StatusRow,
  width: number,
  agent?: AgentServiceStatus,
): void {
  d.log(modelLine(row, width));
  for (const n of row.notOffered ?? []) {
    d.log(`  not offered: ${String(n.toolId)} (${String(n.reason)})`);
  }
  if (row.service === "iac") logIacGrants(d, row);
  if (row.service === "kubernetes" && row.enabled) logK8sGrants(d, row);
  logAgentRow(d, agent);
}

/** `status` for user MCP servers: one block per server with an approval, apart from the model's list. */
function logUserMcpSection(d: ConnectorWritesDeps, agent: AgentStatus | undefined): void {
  const servers = (agent?.services ?? []).filter((s) => s.userMcp === true);
  if (servers.length === 0) return;
  d.log("User MCP servers (outside agents):");
  for (const a of servers) {
    const unverified =
      typeof a.unverified === "string" ? ` (unverified: ${stripControl(a.unverified)})` : "";
    d.log(`  ${stripControl(a.service)}: ${String(a.approved)} approved${unverified}`);
    for (const t of a.suspended ?? []) d.log(`  ${suspendedLine(t)}`);
    if (Array.isArray(a.notListed) && a.notListed.length > 0) {
      d.log(`    not listed now: ${a.notListed.map((t) => stripControl(String(t))).join(", ")}`);
    }
  }
}

/** The agent door's hint while nothing is approved; nothing for an older gateway. */
function logAgentTail(d: ConnectorWritesDeps, agent: AgentStatus | undefined): void {
  if (agent === undefined) return;
  if (typeof agent.hint === "string") d.log(stripControl(agent.hint));
}

/** The agent policy line: allows, or which capability the organisation turned off (OR-AD-15). */
function agentPolicyLine(agent: AgentStatus): string {
  const off = Array.isArray(agent.lockedOff)
    ? agent.lockedOff.map((c) => stripControl(String(c)))
    : [];
  if (agent.policyAllows === true) {
    // Connector writes are allowed; the user MCP lockoff is a separate switch that closes only user MCP tools.
    return off.includes("user_mcp_model_access")
      ? "Agent policy: allows connector writes; your organisation turned off user_mcp_model_access, so outside agents cannot use user MCP tools"
      : "Agent policy: allows";
  }
  return off.length === 0
    ? "Agent policy: forbids (connector_write_model_access or mcp_action)"
    : `Agent policy: forbids (your organisation turned off ${off.join(" and ")})`;
}

export async function runStatus(d: ConnectorWritesDeps, tail: string[]): Promise<void> {
  const json = tail.includes("--json");
  if (tail.length > (json ? 1 : 0)) {
    usage(d, STATUS_USAGE);
    return;
  }
  try {
    // The connection is `cli` (declared on connect): the gateway runs the live check (and the sticky
    // mark) only for a cli or ui connection, and replies with the stored view to any other kind.
    const res = await d.call("connector.writesStatus", {});
    if (json) {
      d.log(JSON.stringify(res, null, 2));
      return;
    }
    const r = isRecord(res) ? res : {};
    const rows = (Array.isArray(r["services"]) ? r["services"] : []) as StatusRow[];
    const width = rows.reduce((w, row) => Math.max(w, row.service.length), 0);
    const agent = isRecord(r["agent"]) ? (r["agent"] as AgentStatus) : undefined;
    const agentByService = new Map((agent?.services ?? []).map((s) => [s.service, s]));
    for (const row of rows) logStatusRow(d, row, width, agentByService.get(row.service));
    logUserMcpSection(d, agent);
    logAgentTail(d, agent);
    d.log(
      r["policyAllows"] === true
        ? "Policy: allows"
        : "Policy: forbids (connector_write_model_access)",
    );
    if (agent !== undefined) {
      d.log(agentPolicyLine(agent));
      if (agent.checked === false) {
        d.log("Agent tools were not re-checked against their connectors (not a cli connection).");
      }
    }
  } catch (e) {
    reportError(d, e);
  }
}
