/** `incident.debt`, `incident.findings` and `incident.causes`: the bounded reads over more than one record. */

import { scanDebt } from "../../debt/debt-scan.ts";
import { DEBT_DEFAULTS } from "../../debt/debt-types.ts";
import { readGitHistory } from "../../debt/git-history.ts";
import { readCauseReport } from "../../incident/cause-report-read.ts";
import { listFindings } from "../../incident/finding-store.ts";
import {
  INCIDENT_LIST_MAX,
  type IncidentRpcCtx,
  IncidentRpcError,
  readServiceConfigs,
  requireKeys,
} from "./context.ts";

function boundedInt(
  method: string,
  p: Record<string, unknown>,
  key: string,
  fallback: number,
  max: number,
): number {
  const v = p[key];
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max) {
    throw new IncidentRpcError(-32602, `${method}: ${key} must be an integer 1..${String(max)}`);
  }
  return v;
}

/** `incident.debt` (IC7b): never reaches git with a param; the integers only filter in TypeScript. */
export async function debt(ctx: IncidentRpcCtx, raw: unknown): Promise<unknown> {
  const m = "incident.debt";
  const p = requireKeys(m, raw, ["since", "untouched", "minIncidents", "limit"]);
  const input = {
    sinceDays: boundedInt(m, p, "since", DEBT_DEFAULTS.sinceDays, 3650),
    untouchedDays: boundedInt(m, p, "untouched", DEBT_DEFAULTS.untouchedDays, 3650),
    minIncidents: boundedInt(m, p, "minIncidents", DEBT_DEFAULTS.minIncidents, 50),
    limit: boundedInt(m, p, "limit", DEBT_DEFAULTS.limit, INCIDENT_LIST_MAX),
  };
  const d = ctx.debt;
  if (d === undefined) {
    throw new IncidentRpcError(
      -32000,
      "ERR_DEBT_UNAVAILABLE: the debt scan is not wired on this gateway",
    );
  }
  return scanDebt(
    ctx.db,
    { ...input, nowMs: (d.now ?? Date.now)() },
    d.roots(),
    d.git ?? ((root) => readGitHistory(root)),
  );
}

export const FINDINGS_LIST_DEFAULT = 50;
export const FINDINGS_LIST_MAX = 500;

/** `incident.findings`: open findings first (newest first), then with `all` the cleared ones. Read only. */
export function findings(ctx: IncidentRpcCtx, raw: unknown): unknown {
  const p = requireKeys("incident.findings", raw, ["all", "limit"]);
  const all = p["all"];
  if (all !== undefined && typeof all !== "boolean") {
    throw new IncidentRpcError(-32602, "incident.findings: all must be a boolean");
  }
  const limit = p["limit"] ?? FINDINGS_LIST_DEFAULT;
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > FINDINGS_LIST_MAX
  ) {
    throw new IncidentRpcError(
      -32602,
      `incident.findings: limit must be an integer 1..${String(FINDINGS_LIST_MAX)}`,
    );
  }
  const rows = listFindings(ctx.db, { all: all === true, limit });
  return {
    findings: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      key: r.finding_key,
      service: r.service,
      detail: JSON.parse(r.detail_json) as unknown,
      openedAtMs: r.opened_at_ms,
      lastSeenAtMs: r.last_seen_at_ms,
      clearedAtMs: r.cleared_at_ms,
    })),
  };
}

const CAUSES_DEFAULT_DAYS = 365;

/** `incident.causes`: how often the listed order was right, over the closed incidents of a period. Read only. */
export async function causes(ctx: IncidentRpcCtx, raw: unknown): Promise<unknown> {
  const m = "incident.causes";
  const p = requireKeys(m, raw, ["sinceDays"]);
  return readCauseReport(ctx.db, {
    sinceDays: boundedInt(m, p, "sinceDays", CAUSES_DEFAULT_DAYS, 3650),
    nowMs: (ctx.now ?? Date.now)(),
    configs: readServiceConfigs(ctx),
  });
}
