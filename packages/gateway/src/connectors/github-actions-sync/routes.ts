import { isValidRepoId } from "../../servicecatalog/repo-file-fetch.ts";
import { asRecord, stringField } from "../unknown-record.ts";
import { type GhaRun, type GithubAnswer, repoUrl, tryGithubGet } from "./api.ts";
import type { GhaCursor, Route, RouteState } from "./cursor.ts";
import { LOGIN } from "./login.ts";
import { newestOwnPulls } from "./own-pulls.ts";

/** An answer is good for this long. */
export const ASK_AGAIN_MS = 3_600_000;
const RETRY_MS = 600_000;

/** What GitHub calls an author who has no say in a repository. */
const OUTSIDER: ReadonlySet<string> = new Set([
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "NONE",
]);

/** Whether the owner named a repository; `null` when the config cannot tell. */
export type Named = ((repoFull: string) => boolean) | null;

/**
 * Asks GitHub whose token this is, once an hour. Another account starts over: its routes and its removal
 * say nothing about this one. An unanswered question keeps the last answer.
 */
async function refreshAccount(run: GhaRun, cursor: GhaCursor): Promise<void> {
  if (cursor.account !== undefined && run.now < cursor.account.nextAt) return;
  const answer = await tryGithubGet(run, `${run.base.restRoot}/user`);
  const login = stringField(asRecord(answer.json) ?? {}, "login")?.toLowerCase();
  if (login === undefined || !LOGIN.test(login)) {
    if (cursor.account !== undefined) {
      cursor.account = { ...cursor.account, nextAt: run.now + RETRY_MS };
    }
    return;
  }
  run.accountConfirmed = true;
  if (cursor.account !== undefined && cursor.account.login !== login) forget(cursor);
  cursor.account = { login, origin: run.base.webOrigin, nextAt: run.now + ASK_AGAIN_MS };
}

/** Drops everything that rests on the account. */
export function forget(cursor: GhaCursor): void {
  delete cursor.account;
  cursor.routes = {};
  cursor.clean = {};
}

/** The owner may push here (or do more); `undefined` when the answer does not say. */
function mayWrite(answer: GithubAnswer, full: string): boolean | undefined {
  const repo = asRecord(answer.json) ?? {};
  // A renamed repository answers under its new name; the search below would look for the old one.
  if (stringField(repo, "full_name")?.toLowerCase() !== full.toLowerCase()) return undefined;
  const p = asRecord(repo["permissions"]);
  if (p === undefined) return undefined;
  if (p["push"] === true || p["maintain"] === true || p["admin"] === true) return true;
  return p["push"] === false ? false : undefined;
}

/**
 * A classic token lists its scopes, and one of these may write wherever its owner may, so its "may not
 * push" is about the person. Without them, or without a list, it can be the token's own limit.
 */
function tokenMayWrite(answer: GithubAnswer): boolean {
  const scopes = (answer.headers.get("x-oauth-scopes") ?? "").split(",").map((s) => s.trim());
  return scopes.includes("repo") || scopes.includes("public_repo");
}

/** GitHub's own word on whose repository this is; `null` when it is not enough to act on. */
async function askRoute(run: GhaRun, full: string, login: string): Promise<Route | null> {
  if (full.split("/")[0]?.toLowerCase() === login) return "all";
  const answer = await tryGithubGet(run, repoUrl(run, full));
  if (!answer.ok) return null;
  const write = mayWrite(answer, full);
  if (write === undefined) return null;
  if (write) return "all";
  // "May not push" can be the token's limit and not the person's, so GitHub must not contradict it on the
  // owner's own pull requests. Having none there is no contradiction only for a token that may write.
  const page = await newestOwnPulls(run, full, login);
  if (page === null || !page.pulls.every((p) => OUTSIDER.has(p.association))) return null;
  return page.pulls.length > 0 || tokenMayWrite(answer) ? "own" : null;
}

/** Brings the routes of `repos` up to date. Without an answer the last one stays, else all is read. */
export async function refreshRoutes(
  run: GhaRun,
  cursor: GhaCursor,
  repos: readonly string[],
  named: Named,
): Promise<void> {
  // Another instance starts over, whether or not the config can be read.
  if (cursor.account !== undefined && cursor.account.origin !== run.base.webOrigin) forget(cursor);
  // Without the config nobody can say that a repository is not named, so there is nothing to ask for.
  if (named === null) return;
  await refreshAccount(run, cursor);
  const login = cursor.account?.login;
  if (login === undefined) return;
  for (const full of repos) {
    if (run.otherAccount) return;
    const key = full.toLowerCase();
    const last = cursor.routes[key];
    if (named(full) || !isValidRepoId("github", full)) continue;
    if (last !== undefined && run.now < last.nextAt) continue;
    const route = await askRoute(run, full, login);
    cursor.routes[key] = nextRoute(run.now, last, route);
  }
}

function nextRoute(now: number, last: RouteState | undefined, route: Route | null): RouteState {
  if (route !== null) return { route, known: true, at: now, nextAt: now + ASK_AGAIN_MS };
  return {
    route: last?.route ?? "all",
    known: last?.known ?? false,
    at: last?.at ?? 0,
    nextAt: now + RETRY_MS,
  };
}

/** How to read one repository now. A named one is always read whole. */
export function routeOf(cursor: GhaCursor, full: string, named: Named): Route {
  if (named?.(full) === true) return "all";
  return cursor.routes[full.toLowerCase()]?.route ?? "all";
}
