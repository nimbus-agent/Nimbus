// Which Azure DevOps tickets the index may be missing, for the reports that count or list tickets: read from what the
// last sync left behind. A project nobody could read must never look like one without tickets.

import type { Database } from "bun:sqlite";
import { type AzureDevopsReport, azureDevopsReport } from "../../connectors/azure-devops/cursor.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { isConnectorConnected } from "../../db/connector-connected.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import { joinWords } from "../../trackers/registry.ts";
import type { GapNote } from "./findings.ts";

const SERVICE_ID = "azure_devops";
const NAMES_SHOWN = 5;
const SETTING = "[azure_devops] in nimbus.toml";
/** `degraded`: the last run failed, and the next one tries again. */
const FAILED: ReadonlySet<string> = new Set(["degraded", "error", "unauthenticated"]);

function named(names: readonly string[]): string {
  const more = names.length - NAMES_SHOWN;
  return more > 0
    ? `${names.slice(0, NAMES_SHOWN).join(", ")} and ${String(more)} more`
    : joinWords(names, "and");
}

function gap(detail: string, remediation: string): GapNote {
  return { category: "missing_connector", detail: `Azure DevOps: ${detail}`, remediation };
}

function projectGaps({ notAllowed, failed, unread, missing }: AzureDevopsReport): GapNote[] {
  const gaps: GapNote[] = [];
  if (notAllowed.length > 0) {
    gaps.push(
      gap(
        `the token may not read the tickets of ${named(notAllowed)}, so they are missing here.`,
        "Give the token's owner access to the project, or list only the projects you want in `[azure_devops] projects`.",
      ),
    );
  }
  if (failed.length > 0) {
    gaps.push(
      gap(
        `the last read of ${named(failed)} failed, so its newest tickets may be missing here.`,
        "Nimbus asks again by itself; `nimbus connector sync azure_devops` asks now.",
      ),
    );
  }
  if (unread.length > 0) {
    const are = unread.length === 1 ? "is" : "are";
    gaps.push(
      gap(
        `${named(unread)} ${are} not read to its end yet, so tickets are missing here.`,
        "Nimbus goes on by itself; `nimbus connector sync azure_devops` goes on now.",
      ),
    );
  }
  if (missing.length > 0) {
    gaps.push(
      gap(
        `${SETTING} lists ${named(missing)}, and no project of that name was found.`,
        "Correct the name in `[azure_devops] projects`.",
      ),
    );
  }
  return gaps;
}

/** `mine`: the report is about the owner's own open tickets. */
export function azureTicketGaps(
  db: Database,
  { mine = false }: { readonly mine?: boolean } = {},
): GapNote[] {
  if (!isConnectorConnected(db, SERVICE_ID)) return [];
  const report = azureDevopsReport(loadSchedulerState(db, SERVICE_ID)?.cursor ?? null);
  const status = "`nimbus connector status azure_devops` says how the last sync ended.";
  const refused = report?.refused ?? null;
  if (report === null || (refused === null && report.projects === 0)) {
    return [
      gap("it is not known which projects were read, so tickets may be missing here.", status),
    ];
  }
  if (refused !== null) {
    return [
      gap(
        `${SETTING} is refused, so no tickets are read until it is corrected.`,
        "`nimbus config explain` shows what is wrong with it.",
      ),
    ];
  }
  const gaps = projectGaps(report);
  if (gaps.length === 0 && FAILED.has(getConnectorHealth(db, SERVICE_ID).state)) {
    gaps.push(gap("the last sync failed, so its newest tickets may be missing here.", status));
  }
  if (mine && report.mineCapped) {
    gaps.push(
      gap(
        "more than 200 tickets are assigned to you in one project; older ones may be missing here.",
        "Close or reassign old tickets; Nimbus reads the 200 changed last.",
      ),
    );
  }
  return gaps;
}
