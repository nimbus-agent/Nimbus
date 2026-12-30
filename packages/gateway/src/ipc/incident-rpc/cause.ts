/** `incident.causeSet`: the owner says which listed deployment was the cause of a closed incident. */

import { appendAuditEntry } from "../../db/audit-chain.ts";
import { dbTransaction } from "../../db/write.ts";
import { type CauseMark, clearCause, setCause } from "../../incident/cause-store.ts";
import type { IncidentRecordV1 } from "../../incident/incident-record-types.ts";
import { getById } from "../../incident/incident-store.ts";
import { recordCandidates } from "../../incident/record-candidates.ts";
import { isRecord } from "../../util/json-object.ts";
import {
  type IncidentRpcCtx,
  IncidentRpcError,
  parseVersion,
  readServiceConfigs,
  requireKeys,
  storedRecordId,
} from "./context.ts";

const METHOD = "incident.causeSet";
const ID_MAX = 1_024;

/** `unsure` removes a mark. */
type Cause = { readonly deploymentId: string } | "none" | "unsure";

const refused = (message: string): IncidentRpcError => new IncidentRpcError(-32602, message);

function parseCause(v: unknown): Cause {
  if (v === "none" || v === "unsure") return v;
  if (isRecord(v) && Object.keys(v).length === 1) {
    const id = v["deploymentId"];
    if (typeof id === "string" && id !== "" && id.length <= ID_MAX) return { deploymentId: id };
  }
  throw refused(`${METHOD}: cause must be { deploymentId }, "none" or "unsure"`);
}

/** What may be marked is what the owner was shown: the list as it stands now. */
function requireListed(ctx: IncidentRpcCtx, record: IncidentRecordV1, cause: Cause): void {
  const read = recordCandidates(ctx.db, record, readServiceConfigs(ctx));
  const items = read === null || read.status === "unavailable" ? [] : read.list.items;
  if (cause === "none") {
    if (items.length > 0) return;
    throw refused("ERR_CAUSE_NO_CANDIDATES: no deployment is listed for this incident");
  }
  if (cause === "unsure" || items.some((c) => c.deployment.id === cause.deploymentId)) return;
  throw refused("ERR_CAUSE_NOT_LISTED: that deployment is not in the list of this incident");
}

function markOf(cause: Cause, recordVersion: number, decidedAtMs: number): CauseMark | null {
  if (cause === "unsure") return null;
  return cause === "none"
    ? { verdict: "none", recordVersion, decidedAtMs }
    : { verdict: "deployment", deploymentId: cause.deploymentId, recordVersion, decidedAtMs };
}

export function causeSet(ctx: IncidentRpcCtx, raw: unknown): unknown {
  const p = requireKeys(METHOD, raw, ["id", "version", "cause"]);
  const version = parseVersion(METHOD, p["version"]);
  const cause = parseCause(p["cause"]);
  const recordId = storedRecordId(ctx.db, METHOD, p);
  const nowMs = (ctx.now ?? Date.now)();
  // One transaction: nothing changes between the checks and the mark, and there is no mark without its audit line.
  const mark = dbTransaction(ctx.db, (): CauseMark | null => {
    const row = getById(ctx.db, recordId);
    if (row?.version !== version) {
      throw refused(
        "ERR_INCIDENT_CHANGED: the record has changed since it was shown; run it again",
      );
    }
    const record = JSON.parse(row.record_json) as IncidentRecordV1;
    if (record.trigger.status !== "closed") {
      throw refused("ERR_POSTMORTEM_NOT_RESOLVED: a cause is marked once the incident is closed");
    }
    requireListed(ctx, record, cause);
    const next = markOf(cause, version, nowMs);
    if (next === null) {
      if (!clearCause(ctx.db, recordId)) return null;
    } else setCause(ctx.db, recordId, next);
    appendAuditEntry(ctx.db, {
      actionType: "incident.cause.set",
      hitlStatus: "not_required",
      // Ids only: a title is text of a tool.
      actionJson: JSON.stringify({
        recordId,
        version,
        verdict: next?.verdict ?? "removed",
        ...(next?.verdict === "deployment" ? { deploymentId: next.deploymentId } : {}),
      }),
      timestamp: nowMs,
    });
    return next;
  });
  return { recordId, mark };
}
