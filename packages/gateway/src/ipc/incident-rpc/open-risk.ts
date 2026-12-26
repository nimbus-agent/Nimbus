/** The line of `nimbus incident show` that leads to `nimbus incident security` (Phase 12 Wave 3). */

import { openRiskOf } from "../../agents/_lib/security-incident-services.ts";
import type { RecordRow } from "../../incident/incident-store.ts";
import { forgeRepoUrns } from "../../security/findings/normalize.ts";
import { buildServiceViews } from "../../servicecatalog/service-view.ts";
import { isOwnerWriteKind } from "../_lib/owner-kinds.ts";
import type { ClientKind } from "../server/client-kind.ts";
import type { IncidentRpcCtx } from "./context.ts";

/** The triggers that `nimbus incident security` takes too. */
const TAKEN: ReadonlySet<string> = new Set(["pagerduty:incident", "jira:alert"]);

/**
 * The open critical and high findings in the repositories of the record's service. `null` when the service has no
 * known repository, when the brief does not take this trigger, and for `editor`, to which no security brief is served.
 */
export function openRiskFor(ctx: IncidentRpcCtx, row: RecordRow, kind: ClientKind): unknown {
  if (!isOwnerWriteKind(kind) || !TAKEN.has(`${row.trigger_service}:${row.trigger_type}`)) {
    return null;
  }
  try {
    const view = buildServiceViews(ctx.db).find((v) => v.id === row.service);
    const repos = forgeRepoUrns(view?.repos ?? []);
    if (repos.length === 0) return null;
    return { status: "ok", ...openRiskOf(ctx.db, repos, ctx.projectRepos?.() ?? {}) };
  } catch {
    // A malformed `[security.project_repos]`: the record is still shown.
    return { status: "unavailable" };
  }
}
