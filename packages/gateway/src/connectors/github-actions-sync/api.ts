import type { SyncContext } from "../../sync/types.ts";
import { retryAfterDateFromHeader } from "../../sync/types.ts";
import { githubGraphqlUrl, type ValidGithubBase } from "../github-api-base.ts";
import { fetchSameOriginOnly } from "../same-origin-fetch.ts";

export const SERVICE_ID = "github_actions";

/** What one run of the sync shares between its passes. */
export interface GhaRun {
  readonly ctx: SyncContext;
  readonly base: ValidGithubBase;
  readonly headers: Readonly<Record<string, string>>;
  readonly now: number;
  bytes: number;
  /** GitHub said to slow down: no pass after the reading one sends anything more in this run. */
  limited: boolean;
  /** An answer came for another login than the one on record: the token was changed. */
  otherAccount: boolean;
  /** GitHub said in this run whose token it is. */
  accountConfirmed: boolean;
}

export interface GithubAnswer {
  /** The HTTP status, or `null` when no answer came or none was asked for. */
  readonly status: number | null;
  readonly ok: boolean;
  readonly text: string;
  /** The parsed body of a good answer; `undefined` when it is not JSON. */
  readonly json: unknown;
  readonly headers: Headers;
}

const NO_ANSWER: GithubAnswer = {
  status: null,
  ok: false,
  text: "",
  json: undefined,
  headers: new Headers(),
};

/**
 * Slows the shared GitHub limiter down when the answer says so. A 403 without a mark is a plain refusal:
 * an Enterprise Server can run without limits, and must not have every refusal end the run's passes.
 */
function noteRateLimit(run: GhaRun, res: Response, body: string): void {
  const retryAfter = res.headers.get("retry-after");
  const remaining = res.headers.get("x-ratelimit-remaining");
  const limited =
    res.status === 429 ||
    (res.status === 403 &&
      (remaining === "0" || retryAfter !== null || /rate limit/i.test(body.slice(0, 4096))));
  if (!limited) return;
  run.limited = true;
  const seconds = Number.parseInt(retryAfter ?? "", 10);
  const ms =
    Number.isFinite(seconds) && seconds > 0
      ? seconds * 1000
      : Math.max(60_000, retryAfterDateFromHeader(retryAfter, 60).getTime() - Date.now());
  run.ctx.rateLimiter.penalise("github", ms);
}

async function send(run: GhaRun, url: string, init: RequestInit): Promise<GithubAnswer> {
  await run.ctx.rateLimiter.acquire("github");
  const res = await fetchSameOriginOnly(url, init);
  const text = await res.text();
  run.bytes += text.length;
  noteRateLimit(run, res, text);
  let json: unknown;
  if (res.ok) {
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      json = undefined;
    }
  }
  return { status: res.status, ok: res.ok, text, json, headers: res.headers };
}

export function repoUrl(run: GhaRun, full: string, rest = ""): string {
  const path = full.split("/").map(encodeURIComponent).join("/");
  return `${run.base.restRoot}/repos/${path}${rest}`;
}

/** A GET whose network failure is the caller's, as the plain run list has always been. */
export function githubGet(run: GhaRun, url: string): Promise<GithubAnswer> {
  return send(run, url, { headers: { ...run.headers } });
}

/** A GET that never throws: an unreachable GitHub, or a run already told to slow down, is no answer. */
export async function tryGithubGet(run: GhaRun, url: string): Promise<GithubAnswer> {
  if (run.limited) return NO_ANSWER;
  try {
    return await githubGet(run, url);
  } catch {
    return NO_ANSWER;
  }
}

/** One GraphQL READ, to the host that already gets the token. Never throws. */
export async function tryGithubQuery(
  run: GhaRun,
  query: string,
  variables: Readonly<Record<string, unknown>>,
): Promise<GithubAnswer> {
  if (run.limited) return NO_ANSWER;
  try {
    return await send(run, githubGraphqlUrl(run.base), {
      method: "POST",
      headers: { ...run.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
  } catch {
    return NO_ANSWER;
  }
}
