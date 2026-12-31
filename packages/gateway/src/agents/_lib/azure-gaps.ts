// Which Azure DevOps tickets, pull requests and builds the index may be missing, for the reports that count or list them: read
// from what the last sync left behind. A project nobody could read must never look like one without work.

import type { Database } from "bun:sqlite";
import { type AzureDevopsReport, azureDevopsReport } from "../../connectors/azure-devops/cursor.ts";
import type { PartReport, PartTroubles } from "../../connectors/azure-devops/part-report.ts";
import { MAX_OPEN } from "../../connectors/azure-devops/pull-requests.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { isConnectorConnected } from "../../db/connector-connected.ts";
import type { DoraProvider, ParsedDoraRepoUrn } from "../../metrics/dora-config.ts";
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

type Problem = {
  /** The cause alone, for a sentence that says the effect in its own words. */
  readonly why: string;
  readonly detail: string;
  readonly remediation: string;
};

const because = (why: string, effect: string, remediation: string): Problem => ({
  why,
  detail: `${why}, so ${effect}.`,
  remediation,
});

const alone = (why: string, remediation: string): Problem => ({
  why,
  detail: `${why}.`,
  remediation,
});

function named(names: readonly string[]): string {
  const more = names.length - NAMES_SHOWN;
  return more > 0
    ? `${names.slice(0, NAMES_SHOWN).join(", ")} and ${String(more)} more`
    : joinWords(names, "and");
}

function ticketProblems({ notAllowed, failed, unread }: AzureDevopsReport): Problem[] {
  const found: Problem[] = [];
  if (notAllowed.length > 0) {
    const why = `the token may not read the tickets of ${named(notAllowed)}`;
    found.push(because(why, "they are missing here", GIVE_ACCESS));
  }
  if (failed.length > 0) {
    const why = `the last read of ${named(failed)} failed`;
    found.push(because(why, "its newest tickets may be missing here", ASKS_AGAIN));
  }
  if (unread.length > 0) {
    const why = `${named(unread)} ${unread.length === 1 ? "is" : "are"} not read to its end yet`;
    found.push(because(why, "tickets are missing here", GOES_ON));
  }
  return found;
}

/** A part that needs a right of its own. */
type Part = {
  readonly thing: "pull requests" | "builds";
  readonly right: string;
  readonly report: PartReport;
};

const pullRequestsOf = ({ prs }: AzureDevopsReport): Part => ({
  thing: "pull requests",
  right: "Code (Read)",
  report: prs,
});
const buildsOf = ({ builds }: AzureDevopsReport): Part => ({
  thing: "builds",
  right: "Build (Read)",
  report: builds,
});

const thingsOf = (parts: readonly Part[]): string =>
  joinWords(
    parts.map((part) => part.thing),
    "and",
  );

const TROUBLES: readonly {
  readonly kind: keyof PartTroubles;
  readonly say: (things: string, projects: string) => Problem;
}[] = [
  {
    kind: "notAllowed",
    say: (things, projects) =>
      because(
        `the token may not read the ${things} of ${projects}`,
        "they are missing here",
        GIVE_ACCESS,
      ),
  },
  {
    kind: "failed",
    say: (things, projects) =>
      because(
        `the last read of the ${things} of ${projects} failed`,
        "the newest may be missing here",
        ASKS_AGAIN,
      ),
  },
  {
    kind: "unread",
    say: (things, projects) =>
      because(
        `the ${things} of ${projects} are not read to their end yet`,
        "some are missing here",
        GOES_ON,
      ),
  },
];

/** What two parts share with the same projects is said once. */
function partProblems(parts: readonly Part[]): Problem[] {
  const found: Problem[] = [];
  const refused = parts.filter((part) => part.report.refused);
  if (refused.length > 0) {
    const rights = joinWords(
      refused.map((part) => part.right),
      "and",
    );
    const again = `Create a token that also has ${rights}, then run \`nimbus connector auth azure_devops\`.`;
    found.push(because(`the token lacks ${rights}`, `no ${thingsOf(refused)} are read`, again));
  }
  const allowed = parts.filter((part) => !part.report.refused);
  for (const { kind, say } of TROUBLES) {
    const byProjects = new Map<string, Part[]>();
    for (const part of allowed) {
      const names = part.report[kind];
      if (names.length === 0) continue;
      byProjects.set(named(names), [...(byProjects.get(named(names)) ?? []), part]);
    }
    for (const [projects, its] of byProjects) found.push(say(thingsOf(its), projects));
  }
  return found;
}

function cappedProblem({ prs }: AzureDevopsReport): Problem[] {
  if (!prs.openCapped) return [];
  const limit = MAX_OPEN.toLocaleString("en-US");
  return [
    because(
      `there are more than ${limit} open pull requests, and only ${limit} are read`,
      "some are missing here",
      "List only the projects you want in `[azure_devops] projects`.",
    ),
  ];
}

/** The report of the last run, or what kept everything from being read. */
function reportOrProblem(
  db: Database,
  what: string,
): { readonly report: AzureDevopsReport } | { readonly problem: Problem } {
  const report = azureDevopsReport(loadSchedulerState(db, SERVICE_ID)?.cursor ?? null);
  if (report !== null && report.refused !== null) {
    return {
      problem: because(
        `${SETTING} is refused`,
        `no ${what} are read until it is corrected`,
        "`nimbus config explain` shows what is wrong with it.",
      ),
    };
  }
  if (report !== null && report.projects.length > 0) return { report };
  const why = "it is not known which projects were read";
  return { problem: because(why, `${what} may be missing here`, STATUS) };
}

export type AzureParts = {
  readonly tickets?: boolean;
  /** The report is about the owner's own open tickets. */
  readonly mine?: boolean;
  readonly pullRequests?: boolean;
  readonly builds?: boolean;
};

const wordsFor = (parts: AzureParts): string =>
  joinWords(
    [
      ...(parts.tickets ? ["tickets"] : []),
      ...(parts.pullRequests ? ["pull requests"] : []),
      ...(parts.builds ? ["builds"] : []),
    ],
    "and",
  );

/**
 * The last sync read nothing at all. Said beside every other reason: a right the token never had does not explain why
 * the rest is old. Only what is read at all can be old.
 */
function failedSync(
  db: Database,
  { prs, builds }: AzureDevopsReport,
  parts: AzureParts,
): Problem[] {
  const what = wordsFor({
    tickets: parts.tickets === true,
    pullRequests: parts.pullRequests === true && !prs.refused,
    builds: parts.builds === true && !builds.refused,
  });
  if (what === "" || !FAILED.has(getConnectorHealth(db, SERVICE_ID).state)) return [];
  return [because("the last sync failed", `the newest ${what} may be missing here`, STATUS)];
}

const partsOf = (report: AzureDevopsReport, wanted: AzureParts): Part[] => [
  ...(wanted.pullRequests ? [pullRequestsOf(report)] : []),
  ...(wanted.builds ? [buildsOf(report)] : []),
];

function problems(db: Database, parts: AzureParts): Problem[] {
  const what = wordsFor(parts);
  const read = reportOrProblem(db, what);
  if ("problem" in read) return [read.problem];
  const { report } = read;
  const found = [
    ...(parts.tickets ? ticketProblems(report) : []),
    ...partProblems(partsOf(report, parts)),
    ...(parts.pullRequests ? cappedProblem(report) : []),
  ];
  if (report.missing.length > 0) {
    found.push(
      alone(
        `${SETTING} lists ${named(report.missing)}, and no project of that name was found`,
        "Correct the name in `[azure_devops] projects`.",
      ),
    );
  }
  found.push(...failedSync(db, report, parts));
  if (parts.mine === true && report.mineCapped) {
    found.push(
      alone(
        "more than 200 tickets are assigned to you in one project; older ones may be missing here",
        "Close or reassign old tickets; Nimbus reads the 200 changed last.",
      ),
    );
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

/** What a number is made of. `lasting` leaves out what the next sync may already have mended. */
export type RepoParts = {
  readonly pullRequests: boolean;
  readonly builds: boolean;
  readonly lasting?: boolean;
};

/** Only the projects these repositories are in: another project's trouble says nothing about this service. */
function onlyProjects(part: Part, projects: ReadonlySet<string>, lasting: boolean): Part {
  const its = (names: readonly string[]): string[] =>
    names.filter((name) => projects.has(azureNamePart(name)));
  const { report } = part;
  return {
    ...part,
    report: {
      refused: report.refused,
      notAllowed: its(report.notAllowed),
      failed: lasting ? [] : its(report.failed),
      unread: lasting ? [] : its(report.unread),
    },
  };
}

function notRead(names: readonly string[], what: string): string {
  const [are, projects, their] =
    names.length === 1 ? ["is", "a project", "its"] : ["are", "projects", "their"];
  return `${named(names)} ${are} in ${projects} that Nimbus does not read, so ${their} ${what} are missing here.`;
}

/** What is missing of repositories in Azure Repos. */
function azureCodeProblems(db: Database, names: readonly string[], parts: RepoParts): string[] {
  const what = wordsFor(parts);
  const lasting = parts.lasting === true;
  const state = reportOrProblem(db, what);
  if ("problem" in state) return [state.problem.detail];
  const { report } = state;
  const inOrg = `${azureNamePart(report.org)}/`;
  const projectOf = (name: string): string => name.split("/")[1] ?? "";
  const read = new Set(report.projects.map(azureNamePart));
  const ours = names.filter((name) => name.startsWith(inOrg));
  const elsewhere = names.filter((name) => !name.startsWith(inOrg));
  const unread = ours.filter((name) => !read.has(projectOf(name)));
  const found: string[] = [];
  if (elsewhere.length > 0) {
    found.push(
      `Nimbus is signed in to the organization ${report.org}, so the ${what} of ${named(elsewhere)} are missing here.`,
    );
  }
  if (unread.length > 0) found.push(notRead(unread, what));
  if (ours.length > unread.length) {
    const projects = new Set(ours.map(projectOf));
    const its = partsOf(report, parts).map((part) => onlyProjects(part, projects, lasting));
    const capped = parts.pullRequests ? cappedProblem(report) : [];
    const failed = lasting ? [] : failedSync(db, report, parts);
    found.push(...[...partProblems(its), ...capped, ...failed].map((p) => p.detail));
  }
  return found;
}

/**
 * What is missing of repositories on GitHub: any project may build them, and most are built by GitHub alone. So every
 * project's trouble counts, and all of it is said under the condition.
 */
function githubCodeProblems(db: Database, names: readonly string[]): string[] {
  const read = reportOrProblem(db, "builds");
  const refused = "report" in read && read.report.builds.refused;
  const causes =
    "problem" in read
      ? [read.problem]
      : [
          ...partProblems([buildsOf(read.report)]),
          ...failedSync(db, read.report, { builds: true }),
        ];
  if (causes.length === 0) return [];
  const why = causes.map((problem) => problem.why).join("; ");
  const are = refused ? "are" : "may be";
  return [`if it builds ${named(names)}, those builds ${are} missing here: ${why}.`];
}

/** Our own words begin a later sentence with a capital; a name stays as it is written. */
const sentences = (found: readonly string[]): string =>
  found
    .map((text, i) =>
      i > 0 && /^(?:the|there|it|if) /.test(text)
        ? text.charAt(0).toUpperCase() + text.slice(1)
        : text,
    )
    .join(" ");

const namesOn = (provider: DoraProvider, repos: readonly ParsedDoraRepoUrn[]): string[] =>
  repos.filter((repo) => repo.provider === provider).map((repo) => repo.providerId);

/** What to say beside a number made from these repositories; null when there is nothing to say. */
export function azureRepoNote(
  db: Database,
  repos: readonly ParsedDoraRepoUrn[],
  parts: RepoParts,
): string | null {
  const azure = namesOn("azure_devops", repos);
  const github = parts.builds ? namesOn("github", repos) : [];
  if (azure.length + github.length === 0 || !isConnectorConnected(db, SERVICE_ID)) return null;
  const found = [
    ...(azure.length > 0 ? azureCodeProblems(db, azure, parts) : []),
    ...(github.length > 0 ? githubCodeProblems(db, github) : []),
  ];
  return found.length === 0 ? null : `Azure DevOps: ${sentences(found)}`;
}

/**
 * Whether builds of these repositories may exist that Nimbus has not read, so that a missing one means nothing. Only
 * for code in Azure Repos: whoever builds with GitHub alone must not lose a warning because a token lacks a right.
 */
export function azureBuildsUnknown(db: Database, repos: readonly ParsedDoraRepoUrn[]): boolean {
  const azure = repos.filter((repo) => repo.provider === SERVICE_ID);
  return azureRepoNote(db, azure, { pullRequests: false, builds: true }) !== null;
}

/** The same as a gap of a report about the services these repositories belong to. */
export function azureServiceGaps(db: Database, repos: readonly ParsedDoraRepoUrn[]): GapNote[] {
  const detail = azureRepoNote(db, repos, { pullRequests: true, builds: true });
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
