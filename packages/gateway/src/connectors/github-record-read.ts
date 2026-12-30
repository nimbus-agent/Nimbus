// One bounded read of one GitHub JSON record, and what its answer means. Shared by the pull-detail pass,
// the open-row recheck and the bot-PR pass, so all three treat a 401, a 403 and a timeout the same way.

import { type SyncContext, UnauthenticatedError } from "../sync/types.ts";
import { readBodyCapped } from "../util/read-body-capped.ts";
import { SNAPSHOT_FETCH_TIMEOUT_MS } from "./_lib/work-snapshot-run.ts";
import {
  buildGithubEventHeaders,
  throwGithubRateLimitErrorIfApplicable,
  throwIfGithub403IsRateLimit,
} from "./github-rest-support.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";
import { asRecord } from "./unknown-record.ts";

export type GithubRecordRequest = {
  readonly url: string;
  readonly pat: string;
  /** Names the request in an error; never the URL. */
  readonly label: string;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
};

export type GithubRecordAnswer = {
  readonly rec: Record<string, unknown> | undefined;
  readonly status: number;
};

/** Far above any real answer; a larger one is not read to its end. */
const MAX_BODY_BYTES = 16 * 1024 * 1024;

/**
 * GET on the configured host; a 401, a rate limit and a timeout throw. `rec` is undefined for a non-ok
 * or bad body. A 403 is a rate limit only as `throwIfGithub403IsRateLimit` says; otherwise a non-ok.
 */
export async function readGithubRecord(
  ctx: SyncContext,
  request: GithubRecordRequest,
): Promise<GithubRecordAnswer> {
  const { label } = request;
  // Judged before the body is read: a body that stalls or breaks must not turn a refused token or a
  // rate limit into an ordinary failure. Only a 403 needs its body to say what it is.
  const judge = (res: Response): void => {
    if (res.status === 401) throw new UnauthenticatedError(`GitHub ${label}: unauthorized (401)`);
    if (res.status !== 403) throwGithubRateLimitErrorIfApplicable(ctx, res, label);
  };
  const { res, text } = await readGithubText(request, judge);
  if (res.status === 403) {
    throwIfGithub403IsRateLimit(ctx, res, text ?? "", label);
    return { rec: undefined, status: res.status };
  }
  if (!res.ok || text === null) return { rec: undefined, status: res.status };
  try {
    return { rec: asRecord(JSON.parse(text) as unknown), status: res.status };
  } catch {
    return { rec: undefined, status: res.status };
  }
}

/**
 * The request and its body read under one deadline, with the snapshot searches' ref'd timer
 * (`AbortSignal.timeout`'s timer does not keep the loop alive) and their race, so a fetch that
 * ignores the signal is bounded too. The timeout throws, and so may `judge`, before the body. `text` is
 * null for a body over the size limit.
 */
export async function readGithubText(
  request: GithubRecordRequest,
  judge: (res: Response) => void,
): Promise<{ res: Response; text: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    request.timeoutMs ?? SNAPSHOT_FETCH_TIMEOUT_MS,
  );
  const timedOut = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(new Error(`GitHub ${request.label} request timed out`)),
      { once: true },
    );
  });
  const read = async (): Promise<{ res: Response; text: string | null }> => {
    const init = {
      headers: buildGithubEventHeaders(request.pat, null),
      signal: controller.signal,
    };
    const res = await fetchSameOriginOnly(request.url, init, request.fetchImpl);
    judge(res);
    const body = await readBodyCapped(res, MAX_BODY_BYTES, controller.signal);
    return { res, text: body === null ? null : new TextDecoder().decode(body) };
  };
  try {
    return await Promise.race([read(), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** 404, 410 and 451: an answer, "not there, or not shown to this token". Any other failure is none. */
export function isNotShownStatus(status: number): boolean {
  return status === 404 || status === 410 || status === 451;
}
