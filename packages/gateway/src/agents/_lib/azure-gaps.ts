// Which Azure DevOps tickets and pull requests the index may be missing, for the reports that count or list them: read
// from what the last sync left behind. A project nobody could read must never look like one without work.

import type { Database } from "bun:sqlite";
import { type AzureDevopsReport, azureDevopsReport } from "../../connectors/azure-devops/cursor.ts";
import type { PullRequestReport } from "../../connectors/azure-devops/pr-cursor.ts";
import { MAX_OPEN } from "../../connectors/azure-devops/pull-requests.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { isConnectorConnected } from "../../db/connector-connected.ts";
import type { ParsedDoraRepoUrn } from "../../metrics/dora-config.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import { joinWords } from "../../trackers/registry.ts";
import { azureNamePart } from "../../util/azure-repo-name.ts";
import type { GapNote } from "./findings.ts";

const SERVICE_ID = "azure_devops";
const NAMES_SHOWN = 5;
const SETTING = "[azure_devops] in nimbus.toml";
/** `degraded`: the last run failed, and the next one tries again. */
const FAILED: ReadonlySet<string> = new Set(["degraded", "error", "unauthenticated"]);
const STATUS = "`nimbus connector status azure_devops` says how the last sync ended.";
const ASKS_AGAIN = "Nimbus asks again by itself; `nimbus connector sync azure_devops` asks now.";
const GOES_ON = "Nimbus goes on by itself; `nimbus connector sync azure_devops` goes on now.";
const GIVE_ACCESS =
  "Give the token's owner access to the project, or list only the projects you want in `[azure_devops] projects`.";

type Problem = { readonly detail: string; readonly remediation: string };

function named(names: readonly string[]): string {
  const more = names.length - NAMES_SHOWN;
  return more > 0
    ? `${names.slice(0, NAMES_SHOWN).join(", ")} and ${String(more)} more`
    : joinWords(names, "and");
}

function ticketProblems({ notAllowed, failed, unread }: AzureDevopsReport): Problem[] {
  const found: Problem[] = [];
  if (notAllowed.length > 0) {
    found.push({
      detail: `the token may not read the tickets of ${named(notAllowed)}, so they are missing here.`,
      remediation: GIVE_ACCESS,
    });
  }
  if (failed.length > 0) {
    found.push({
      detail: `the last read of ${named(failed)} failed, so its newest tickets may be missing here.`,
      remediation: ASKS_AGAIN,
    });
  }
  if (unread.length > 0) {
    const are = unread.length === 1 ? "is" : "are";
    found.push({
      detail: `${named(unread)} ${are} not read to its end yet, so tickets are missing here.`,
      remediation: GOES_ON,
    });
  }
  return found;
}

function pullRequestProblems(prs: PullRequestReport): Problem[] {
  if (prs.refused) {
    return [
      {
        detail: "the token lacks Code (Read), so no pull requests are read.",
        remediation:
          "Create a token that also has Code (Read), then run `nimbus connector auth azure_devops`.",
      },
    ];
  }
  const found: Problem[] = [];
  if (prs.notAllowed.length > 0) {
    found.push({
      detail: `the token may not read the pull requests of ${named(prs.notAllowed)}, so they are missing here.`,
      remediation: GIVE_ACCESS,
    });
  }
  if (prs.failed.length > 0) {
    found.push({
      detail: `the last read of the pull requests of ${named(prs.failed)} failed, so the newest may be missing here.`,
      remediation: ASKS_AGAIN,
    });
  }
  if (prs.unread.length > 0) {
    found.push({
      detail: `the pull requests of ${named(prs.unread)} are not read to their end yet, so some are missing here.`,
      remediation: GOES_ON,
    });
  }
  if (prs.openCapped) {
    const limit = MAX_OPEN.toLocaleString("en-US");
    found.push({
      detail: `there are more than ${limit} open pull requests, and only ${limit} are read, so some are missing here.`,
      remediation: "List only the projects you want in `[azure_devops] projects`.",
    });
  }
  return found;
}

/** The report of the last run, or what kept everything from being read. */
function reportOrProblem(
  db: Database,
  what: string,
): { readonly report: AzureDevopsReport } | { readonly problem: Problem } {
  const report = azureDevopsReport(loadSchedulerState(db, SERVICE_ID)?.cursor ?? null);
  if (report !== null && report.refused !== null) {
    return {
      problem: {
        detail: `${SETTING} is refused, so no ${what} are read until it is corrected.`,
        remediation: "`nimbus config explain` shows what is wrong with it.",
      },
    };
  }
  if (report !== null && report.projects.length > 0) return { report };
  return {
    problem: {
      detail: `it is not known which projects were read, so ${what} may be missing here.`,
      remediation: STATUS,
    },
  };
}

/** The last sync ended badly in a way that no project's own trouble explains. */
function failedSync(db: Database, what: string): Problem[] {
  if (!FAILED.has(getConnectorHealth(db, SERVICE_ID).state)) return [];
  return [
    {
      detail: `the last sync failed, so the newest ${what} may be missing here.`,
      remediation: STATUS,
    },
  ];
}

export type AzureParts = {
  readonly tickets?: boolean;
  /** The report is about the owner's own open tickets. */
  readonly mine?: boolean;
  readonly pullRequests?: boolean;
};

function problems(db: Database, parts: AzureParts): Problem[] {
  const what = joinWords(
    [...(parts.tickets ? ["tickets"] : []), ...(parts.pullRequests ? ["pull requests"] : [])],
    "and",
  );
  const read = reportOrProblem(db, what);
  if ("problem" in read) return [read.problem];
  const { report } = read;
  const found = [
    ...(parts.tickets ? ticketProblems(report) : []),
    ...(parts.pullRequests ? pullRequestProblems(report.prs) : []),
  ];
  if (report.missing.length > 0) {
    found.push({
      detail: `${SETTING} lists ${named(report.missing)}, and no project of that name was found.`,
      remediation: "Correct the name in `[azure_devops] projects`.",
    });
  }
  if (found.length === 0) found.push(...failedSync(db, what));
  if (parts.mine === true && report.mineCapped) {
    found.push({
      detail:
        "more than 200 tickets are assigned to you in one project; older ones may be missing here.",
      remediation: "Close or reassign old tickets; Nimbus reads the 200 changed last.",
    });
  }
  return found;
}

export function azureGaps(db: Database, parts: AzureParts): GapNote[] {
  if (!isConnectorConnected(db, SERVICE_ID)) return [];
  return problems(db, parts).map(({ detail, remediation }) => ({
    category: "missing_connector",
    detail: `Azure DevOps: ${detail}`,
    remediation,
  }));
}

/** Only the projects these repositories are in: another project's trouble says nothing about this service. */
function onlyProjects(
  prs: PullRequestReport,
  projects: ReadonlySet<string>,
  lasting: boolean,
): PullRequestReport {
  const its = (names: readonly string[]): string[] =>
    names.filter((name) => projects.has(azureNamePart(name)));
  return {
    ...prs,
    notAllowed: its(prs.notAllowed),
    failed: lasting ? [] : its(prs.failed),
    unread: lasting ? [] : its(prs.unread),
  };
}

function notRead(names: readonly string[]): string {
  const [are, projects, their] =
    names.length === 1 ? ["is", "a project", "its"] : ["are", "projects", "their"];
  return `${named(names)} ${are} in ${projects} that Nimbus does not read, so ${their} pull requests are missing here.`;
}

function repoProblems(
  db: Database,
  report: AzureDevopsReport,
  names: readonly string[],
  lasting: boolean,
): string[] {
  const inOrg = `${azureNamePart(report.org)}/`;
  const projectOf = (name: string): string => name.split("/")[1] ?? "";
  const read = new Set(report.projects.map(azureNamePart));
  const ours = names.filter((name) => name.startsWith(inOrg));
  const elsewhere = names.filter((name) => !name.startsWith(inOrg));
  const unread = ours.filter((name) => !read.has(projectOf(name)));
  const found: string[] = [];
  if (elsewhere.length > 0) {
    found.push(
      `Nimbus is signed in to the organization ${report.org}, so the pull requests of ${named(elsewhere)} are missing here.`,
    );
  }
  if (unread.length > 0) found.push(notRead(unread));
  if (ours.length > unread.length) {
    const prs = onlyProjects(report.prs, new Set(ours.map(projectOf)), lasting);
    found.push(...pullRequestProblems(prs).map((p) => p.detail));
  }
  if (found.length === 0 && !lasting) {
    found.push(...failedSync(db, "pull requests").map((p) => p.detail));
  }
  return found;
}

/**
 * What to say beside a number made from the pull requests of these repositories; null when there is nothing to say.
 * `lasting` leaves out what the next sync may already have mended.
 */
export function azureRepoNote(
  db: Database,
  repos: readonly ParsedDoraRepoUrn[],
  { lasting = false }: { readonly lasting?: boolean } = {},
): string | null {
  const names = repos.filter((r) => r.provider === SERVICE_ID).map((r) => r.providerId);
  if (names.length === 0 || !isConnectorConnected(db, SERVICE_ID)) return null;
  const read = reportOrProblem(db, "pull requests");
  const found =
    "problem" in read ? [read.problem.detail] : repoProblems(db, read.report, names, lasting);
  return found.length === 0 ? null : `Azure DevOps: ${found.join(" ")}`;
}

/** The same as a gap of a report about the services these repositories belong to. */
export function azureServiceGaps(db: Database, repos: readonly ParsedDoraRepoUrn[]): GapNote[] {
  const detail = azureRepoNote(db, repos);
  return detail === null
    ? []
    : [
        {
          category: "missing_connector",
          detail,
          remediation: "`nimbus connector status azure_devops` says what could not be read.",
        },
      ];
}
