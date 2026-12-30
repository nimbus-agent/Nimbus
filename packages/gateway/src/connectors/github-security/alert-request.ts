// The requests of the `github_security` connector and what their answers mean. The only file of the gateway that names
// GitHub's secret scanning: every such request carries `hide_secret=true`, so the leaked value is not even sent
// (invariant I74, static rule D60). No text GitHub answered leaves this file, except the alerts themselves.

import {
  httpFailed,
  notJson,
  redirectRefused,
  tooLarge,
  unexpectedAnswer,
  unreachable,
} from "../../sync/request-failed.ts";
import {
  RateLimitError,
  type SyncContext,
  type SyncRequestFailedError,
  UnauthenticatedError,
} from "../../sync/types.ts";
import type { ValidGithubBase } from "../github-api-base.ts";
import { readGithubText } from "../github-record-read.ts";
import {
  throwGithubRateLimitErrorIfApplicable,
  throwIfGithub403IsRateLimit,
} from "../github-rest-support.ts";
import { nextPageUrl } from "../link-header.ts";
import { RedirectRefusedError } from "../same-origin-fetch.ts";
import { asRecord } from "../unknown-record.ts";
import type { AlertList } from "./alert-mapping.ts";

/** `whole`: everything that is open. `changed`: open or not, the last changed first. */
export type ListQuery = { readonly mode: "whole" } | { readonly mode: "changed" };
/** What the next request must carry to go on; null after the last page. */
export type PageNext = Readonly<Record<string, string>> | null;

export type RefusedState = "off" | "not_allowed" | "off_or_not_allowed";
export type PageAnswer =
  | { readonly kind: "page"; readonly alerts: readonly unknown[]; readonly next: PageNext }
  | { readonly kind: "refused"; readonly state: RefusedState }
  | { readonly kind: "failed"; readonly error: SyncRequestFailedError };
export type OneAnswer =
  | { readonly kind: "alert"; readonly alert: unknown }
  | { readonly kind: "gone" }
  | { readonly kind: "unknown" };

/** A refused sign-in, a rate limit and an end of the waiting are thrown; everything else is an answer. */
export type AlertClient = {
  page(repo: string, list: AlertList, query: ListQuery, next: PageNext): Promise<PageAnswer>;
  one(repo: string, list: AlertList, number: number): Promise<OneAnswer>;
};

export const ALERT_PAGE_SIZE = 100;
const MAX_NEXT_LENGTH = 1024;

const LISTS: Readonly<Record<AlertList, { readonly path: string; readonly label: string }>> = {
  dependabot: { path: "dependabot/alerts", label: "Dependabot alerts" },
  code: { path: "code-scanning/alerts", label: "code scanning alerts" },
  secret: { path: "secret-scanning/alerts", label: "secret scanning alerts" },
};

const SAYS_OFF = [
  "disabled",
  "not enabled",
  "must be enabled",
  "no analysis found",
  "not available for archived",
];
const SAYS_NOT_ALLOWED = [
  "not authorized",
  "not accessible by",
  "must have admin rights",
  "must have push access",
];
const REFUSALS: ReadonlySet<number> = new Set([403, 404, 410]);

/** GitHub answers a token without the right often as if the thing did not exist, so a bare 404 stays open. */
function refusedState(text: string): RefusedState {
  let message: unknown;
  try {
    message = asRecord(JSON.parse(text))?.["message"];
  } catch {
    // An unreadable refusal is a refusal still.
  }
  const said = typeof message === "string" ? message.toLowerCase() : "";
  if (SAYS_OFF.some((words) => said.includes(words))) return "off";
  return SAYS_NOT_ALLOWED.some((words) => said.includes(words))
    ? "not_allowed"
    : "off_or_not_allowed";
}

/** Null for a `next` link that carries neither of the two values GitHub pages with. */
function nextOf(link: string): PageNext {
  let params: URLSearchParams;
  try {
    params = new URL(link).searchParams;
  } catch {
    return null;
  }
  const after = params.get("after");
  if (after !== null && after !== "" && after.length <= MAX_NEXT_LENGTH) return { after };
  const page = params.get("page");
  return page !== null && /^\d{1,6}$/.test(page) ? { page } : null;
}

type Read =
  | { readonly kind: "read"; readonly res: Response; readonly text: string }
  | { readonly kind: "failed"; readonly error: SyncRequestFailedError };

/**
 * GitHub sends a renamed repository's requests on to its new address, and that address is GitHub's: every hop carries
 * what was asked, `hide_secret` first of all.
 */
function askingTheSame(url: string, fetchImpl: typeof fetch): typeof fetch {
  const asked = new URL(url).searchParams;
  const send = (hop: string, init?: RequestInit): Promise<Response> => {
    const address = new URL(hop);
    for (const [key, value] of asked) address.searchParams.set(key, value);
    return fetchImpl(hop === url ? url : address.toString(), init);
  };
  return send as typeof fetch;
}

function pageOf(res: Response, text: string, what: string): PageAnswer {
  if (REFUSALS.has(res.status)) return { kind: "refused", state: refusedState(text) };
  if (!res.ok) return { kind: "failed", error: httpFailed(what, res.status) };
  let alerts: unknown;
  try {
    alerts = JSON.parse(text);
  } catch {
    return { kind: "failed", error: notJson(what) };
  }
  if (!Array.isArray(alerts)) return { kind: "failed", error: unexpectedAnswer(what) };
  const link = nextPageUrl(res.headers.get("link"));
  if (link === null) return { kind: "page", alerts, next: null };
  const next = nextOf(link);
  return next === null
    ? { kind: "failed", error: unexpectedAnswer(what) }
    : { kind: "page", alerts, next };
}

export function alertClient(
  ctx: SyncContext,
  credential: { readonly pat: string; readonly base: ValidGithubBase },
  opts: {
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
    /** Waits for the shared request limit; what it throws ends the run. */
    readonly takeTurn?: () => Promise<void>;
  } = {},
): AlertClient {
  const takeTurn = opts.takeTurn ?? (() => ctx.rateLimiter.acquire("github"));

  const address = (
    repo: string,
    list: AlertList,
    number: number | null,
    params: Readonly<Record<string, string>>,
  ): string => {
    const query = new URLSearchParams(number === null ? { per_page: `${ALERT_PAGE_SIZE}` } : {});
    if (list === "secret") query.set("hide_secret", "true");
    for (const [key, value] of Object.entries(params)) query.set(key, value);
    const path = `${credential.base.restRoot}/repos/${repo}/${LISTS[list].path}`;
    const search = query.toString();
    return `${path}${number === null ? "" : `/${number}`}${search === "" ? "" : `?${search}`}`;
  };

  const read = async (url: string, list: AlertList): Promise<Read> => {
    const { label } = LISTS[list];
    const what = `GitHub ${label}`;
    const judge = (res: Response): void => {
      if (res.status === 401) throw new UnauthenticatedError(`${what}: unauthorized (401)`);
      if (res.status !== 403) throwGithubRateLimitErrorIfApplicable(ctx, res, label);
    };
    // Outside the `try`: the end of the waiting is not a failure of this list.
    await takeTurn();
    try {
      const { res, text } = await readGithubText(
        {
          url,
          pat: credential.pat,
          label,
          timeoutMs: opts.timeoutMs,
          fetchImpl: askingTheSame(url, opts.fetchImpl ?? fetch),
        },
        judge,
      );
      throwIfGithub403IsRateLimit(ctx, res, text ?? "", label);
      return text === null
        ? { kind: "failed", error: tooLarge(what) }
        : { kind: "read", res, text };
    } catch (err) {
      if (err instanceof UnauthenticatedError || err instanceof RateLimitError) throw err;
      // `err` is dropped: its text can hold an address or a piece of the answer.
      const redirected = err instanceof RedirectRefusedError;
      return { kind: "failed", error: redirected ? redirectRefused(what) : unreachable(what) };
    }
  };

  return {
    async page(repo, list, query, next) {
      const what = `GitHub ${LISTS[list].label}`;
      const wanted =
        query.mode === "whole" ? { state: "open" } : { sort: "updated", direction: "desc" };
      const got = await read(address(repo, list, null, { ...wanted, ...next }), list);
      if (got.kind === "failed") return got;
      return pageOf(got.res, got.text, what);
    },

    async one(repo, list, number) {
      const got = await read(address(repo, list, number, {}), list);
      if (got.kind === "failed") return { kind: "unknown" };
      if (got.res.status === 404) return { kind: "gone" };
      if (!got.res.ok) return { kind: "unknown" };
      try {
        return { kind: "alert", alert: JSON.parse(got.text) as unknown };
      } catch {
        return { kind: "unknown" };
      }
    },
  };
}
