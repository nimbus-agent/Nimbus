// The words of the security report about GitHub's own alerts: what was read of each list, and what to do where GitHub
// refused. Pure.

import type { GapNote } from "@nimbus-dev/sdk";
import { ALERT_LISTS, type AlertList } from "../../connectors/github-security/alert-mapping.ts";
import type { ListState } from "../../connectors/github-security/read-state.ts";
import {
  type GithubAlertCoverage,
  type GithubRepoCoverage,
  isWholeRead,
} from "./github-alert-coverage.ts";

const LIST_NAMES: Readonly<Record<AlertList, string>> = {
  dependabot: "Dependabot",
  code: "code scanning",
  secret: "leaked secrets",
};
/** The right of a fine-grained token, as GitHub's settings page calls it. */
const RIGHTS: Readonly<Record<AlertList, string>> = {
  dependabot: "Dependabot alerts",
  code: "Code scanning alerts",
  secret: "Secret scanning alerts",
};
const STATE_WORDS: Readonly<Record<ListState, string>> = {
  read: "read",
  cut: "read in part",
  not_read_yet: "not read yet",
  failed: "could not be read",
  off: "off",
  not_allowed: "not allowed",
  off_or_not_allowed: "off or not allowed",
};
const STATE_ORDER = Object.keys(STATE_WORDS) as readonly ListState[];

const WATCH_REMEDIATION =
  "Add the repositories to `[github] watch_repos` in nimbus.toml, or bind them to a service. At most 50 repositories are read.";

const repositories = (n: number): string =>
  `${String(n)} ${n === 1 ? "repository" : "repositories"}`;

function repoLine(r: GithubRepoCoverage): string {
  if (!r.watched) return `- ${r.repoUrn}: GitHub's alerts are not read for this repository`;
  const lists = ALERT_LISTS.map((l) => `${LIST_NAMES[l]} ${STATE_WORDS[r.lists[l].state]}`);
  return `- ${r.repoUrn}: ${lists.join("; ")}`;
}

/** `read for 12 repositories, not allowed for 3`. */
function countedStates(list: AlertList, repos: readonly GithubRepoCoverage[]): string {
  const counted = STATE_ORDER.flatMap((state) => {
    const n = repos.filter((r) => r.lists[list].state === state).length;
    return n === 0 ? [] : [{ state, n }];
  });
  return counted
    .map(({ state, n }, i) => {
      const many = i === 0 ? repositories(n) : String(n);
      return `${STATE_WORDS[state]} for ${many}`;
    })
    .join(", ");
}

/** The lines of `## Coverage`: one per repository, or for the whole index one per list. */
export function githubCoverageLines(c: GithubAlertCoverage | null, wholeIndex: boolean): string[] {
  if (c === null) return [];
  if (!wholeIndex) return c.repos.map(repoLine);
  const lists =
    c.repos.length === 0
      ? []
      : ALERT_LISTS.map((l) => `- GitHub ${LIST_NAMES[l]}: ${countedStates(l, c.repos)}`);
  if (c.dropped === 0) return lists;
  const [are, more] = c.dropped === 1 ? ["is", "repository"] : ["are", "repositories"];
  return [
    ...lists,
    `- GitHub: ${String(c.dropped)} more watched ${more} ${are} not read, because at most 50 are`,
  ];
}

/** What stands above the first section when something was not looked at; null when all was. */
export function githubUnreadSentence(c: GithubAlertCoverage | null): string | null {
  if (c === null) return null;
  if (!c.readYet) return "GitHub's alerts have not been read yet.";
  const total = c.repos.length + c.dropped;
  if (total === 0) return "No GitHub repository is watched, so GitHub's alerts are not read.";
  const unread = c.repos.filter((r) => !isWholeRead(r)).length + c.dropped;
  return unread === 0
    ? null
    : `GitHub's alerts were not all read for ${String(unread)} of ${repositories(total)}; see Coverage.`;
}

function refusalGap(list: AlertList, repos: readonly GithubRepoCoverage[]): GapNote | null {
  const refused = repos.filter((r) => {
    const { state } = r.lists[list];
    return state === "not_allowed" || state === "off_or_not_allowed";
  });
  const [first] = refused;
  if (first === undefined) return null;
  const others = refused.length === 1 ? "" : ` and ${String(refused.length - 1)} more`;
  const unsure = refused.some((r) => r.lists[list].state === "off_or_not_allowed");
  return {
    category: "missing_connector",
    detail: `GitHub did not show Nimbus the ${LIST_NAMES[list]} alerts of ${first.repoUrn}${others}.`,
    remediation: `Give the token the right to read \`${RIGHTS[list]}\` (a classic token: the scope \`security_events\` or \`repo\`)${unsure ? ", or switch the feature on in the repository's settings" : ""}, then run \`nimbus connector sync github_security\`.`,
  };
}

export function githubAlertGaps(c: GithubAlertCoverage | null): GapNote[] {
  if (c === null || !c.readYet) return [];
  const gaps = ALERT_LISTS.flatMap(
    (list) =>
      refusalGap(
        list,
        c.repos.filter((r) => r.watched),
      ) ?? [],
  );
  const unwatched = c.repos.filter((r) => !r.watched).length;
  if (unwatched > 0) {
    const [are, them] = unwatched === 1 ? ["is", "its"] : ["are", "their"];
    gaps.push({
      category: "missing_connector",
      detail: `${repositories(unwatched)} of this target ${are} not among those Nimbus watches, so ${them} GitHub alerts are not read.`,
      remediation: WATCH_REMEDIATION,
    });
  } else if (c.repos.length + c.dropped === 0) {
    gaps.push({
      category: "missing_connector",
      detail: "No GitHub repository is watched, so none of GitHub's alerts are read.",
      remediation: WATCH_REMEDIATION,
    });
  }
  return gaps;
}
