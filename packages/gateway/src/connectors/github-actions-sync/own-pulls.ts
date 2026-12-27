import { isValidRepoId } from "../../servicecatalog/repo-file-fetch.ts";
import { asRecord, extractArray, numberField, stringField } from "../unknown-record.ts";
import { type GhaRun, tryGithubQuery } from "./api.ts";
import { LOGIN } from "./login.ts";

/** One of the owner's pull requests, as far as its runs are recognised by it. */
export interface OwnPull {
  readonly branch: string;
  readonly headSha: string;
  /** Lower case; `null` when the fork is gone. */
  readonly headOwner: string | null;
  readonly open: boolean;
  readonly updatedMs: number;
  readonly association: string;
}

export interface OwnPullPage {
  readonly total: number;
  readonly pulls: readonly OwnPull[];
  readonly next: string | null;
}

/** GitHub's search gives at most this many results. */
export const SEARCH_LIMIT = 1000;
const PAGE = 100;

const QUERY = `
query NimbusOwnPullRequests($q: String!, $first: Int!, $after: String) {
  viewer { login }
  search(type: ISSUE, query: $q, first: $first, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        headRefName
        headRefOid
        headRepositoryOwner { login }
        state
        updatedAt
        authorAssociation
      }
    }
  }
}`;

function parsePull(node: unknown): OwnPull | null {
  const r = asRecord(node) ?? {};
  const branch = stringField(r, "headRefName");
  const headSha = stringField(r, "headRefOid");
  if (branch === undefined || branch === "" || headSha === undefined || headSha === "") return null;
  const owner = asRecord(r["headRepositoryOwner"]);
  return {
    branch,
    headSha,
    headOwner: owner === undefined ? null : (stringField(owner, "login")?.toLowerCase() ?? null),
    open: r["state"] === "OPEN",
    updatedMs: Date.parse(stringField(r, "updatedAt") ?? ""),
    association: stringField(r, "authorAssociation") ?? "",
  };
}

/** `null` for anything but a whole, error-free answer: a partly read page must not look complete. */
function parsePage(json: unknown): (OwnPullPage & { readonly login: string }) | null {
  const root = asRecord(json);
  if (root === undefined || root["errors"] !== undefined) return null;
  const data = asRecord(root["data"]) ?? {};
  const login = stringField(asRecord(data["viewer"]) ?? {}, "login");
  const search = asRecord(data["search"]) ?? {};
  const total = numberField(search, "issueCount");
  const page = asRecord(search["pageInfo"]) ?? {};
  if (login === undefined || total === undefined || !Array.isArray(search["nodes"])) return null;
  const pulls = extractArray(search, "nodes").map(parsePull);
  if (!pulls.every((p) => p !== null)) return null;
  const next = page["hasNextPage"] === true ? (stringField(page, "endCursor") ?? null) : null;
  return { login: login.toLowerCase(), total, pulls, next };
}

async function ownPullPage(
  run: GhaRun,
  full: string,
  login: string,
  opts: {
    readonly sort: string;
    readonly first: number;
    readonly after?: string;
    readonly open?: boolean;
  },
): Promise<OwnPullPage | null> {
  // Both go into the text of a search, so neither may carry more than a name.
  if (!isValidRepoId("github", full) || !LOGIN.test(login)) return null;
  const answer = await tryGithubQuery(run, QUERY, {
    q: `repo:${full} is:pr${opts.open === true ? " is:open" : ""} author:${login} sort:${opts.sort}`,
    first: opts.first,
    after: opts.after ?? null,
  });
  const page = answer.ok ? parsePage(answer.json) : null;
  if (page !== null && page.login !== login) {
    run.otherAccount = true;
    return null;
  }
  return page;
}

/** The 20 most recently updated ones. */
export function newestOwnPulls(
  run: GhaRun,
  full: string,
  login: string,
): Promise<OwnPullPage | null> {
  return ownPullPage(run, full, login, { sort: "updated-desc", first: 20 });
}

/** The open ones, a page at a time from `after` on: for those that are not among the newest. */
export function openOwnPulls(
  run: GhaRun,
  full: string,
  login: string,
  after: string | null,
): Promise<OwnPullPage | null> {
  return ownPullPage(run, full, login, {
    sort: "created-asc",
    first: PAGE,
    open: true,
    ...(after === null ? {} : { after }),
  });
}

/**
 * Every one, or `null` when GitHub did not give the complete list under this login. None at all is
 * `null` too: the route was given for a pull request there, so the search cannot see it any more.
 */
export async function allOwnPulls(
  run: GhaRun,
  full: string,
  login: string,
): Promise<readonly OwnPull[] | null> {
  const pulls: OwnPull[] = [];
  let after: string | undefined;
  for (let page = 0; page < SEARCH_LIMIT / PAGE; page++) {
    const got = await ownPullPage(run, full, login, {
      sort: "created-asc",
      first: PAGE,
      ...(after === undefined ? {} : { after }),
    });
    if (got === null || got.total <= 0 || got.total > SEARCH_LIMIT) return null;
    pulls.push(...got.pulls);
    if (got.next === null) return pulls.length === got.total ? pulls : null;
    after = got.next;
  }
  return null;
}
