// Targeted fetch: which URLs name one build, and indexing that build.

import { itemPrimaryKey } from "../../index/item-store.ts";
import { stripTrailingSlashes } from "../../string/strip-trailing-slashes.ts";
import { FETCH_ONE_TIMEOUT_MS, type FetchOneResult, type SyncContext } from "../../sync/types.ts";
import { basicAuthHeader } from "../basic-auth.ts";
import { fetchOneMissForResponse } from "../fetch-miss-reason.ts";
import { numberField } from "../unknown-record.ts";
import { jenkinsGetJson, jenkinsJobRoot } from "./api.ts";
import { SERVICE_ID } from "./base.ts";
import { jenkinsBuildExternalId, upsertJenkinsBuildRowIfNew } from "./build-row.ts";

/**
 * `https://<host>/job/<name>/.../<n>/` — the only shape targeted fetch supports. Nested Jenkins
 * folders are repeated `/job/` segments, so the path capture allows up to 10 of them.
 *
 * Anchored at both ends and every quantifier bounded: the caller-supplied URL reaches an API
 * path, so a permissive pattern here is a request-forgery surface, not a convenience.
 */
export const JENKINS_BUILD_URL_RE =
  /^https?:\/\/[^/]+((?:\/job\/[\w.%-]{1,100}){1,10})\/(\d{1,10})\/?$/;

/** A capture that is entirely dots (`.`, `..`, `...`) is a path-traversal segment, not a name. */
const ALL_DOTS_RE = /^\.+$/;

const JOB_PATH_PREFIX = "/job/";

/**
 * Decodes a captured `/job/<a>/job/<b>` path into `["a", "b"]`, the exact inverse of
 * `jobPathFromFullName`'s `segs.map((s) => s.trim()).filter(...).map(encodeURIComponent).join("/job/")`.
 * Rejects (returns `null`) on any segment that fails to `decodeURIComponent`, that once decoded
 * is entirely dots, that contains a literal `/` (smuggled via a percent-encoded slash), OR that
 * `.trim()`s to something different from itself.
 *
 * Unlike GitLab's single opaque `/projects/:id` path parameter, each Jenkins job segment is
 * re-`encodeURIComponent`-ed and re-joined with a literal `/job/` separator by
 * `jobPathFromFullName` — so a decoded segment of `".."` reaches the wire as a bare `..` between
 * real `/` characters (dots are unreserved and survive `encodeURIComponent` unescaped), a genuine
 * traversal segment the URL parser would normalize away. Every segment must be checked
 * individually — a single all-dots segment anywhere in a multi-folder path is still dangerous.
 *
 * The `name !== name.trim()` check exists because `jobPathFromFullName` ALSO `.trim()`s each
 * segment before re-encoding it, so a decoded name carrying leading/trailing whitespace
 * (reachable via `%20`, `%09`, `%0a`, `%c2%a0`, ...) is not a fixed point of it: the request this
 * file actually issues goes to the TRIMMED job (a real, different job that may legitimately
 * exist), while a naive write would key the row on the UNTRIMMED name — forking a duplicate
 * external id that shares the real job's `url`/`resolve_key` and makes the real build permanently
 * `ambiguous` on resolve.
 *
 * Deliberately NOT a round-trip through `jobPathFromFullName`'s re-`encodeURIComponent` output:
 * that would also reject perfectly valid, differently-cased or over-encoded percent-encoding
 * (lowercase hex, or `%2E`/`%7E`/`%27`/`%21`/`%2A`/`%28` for characters `encodeURIComponent`
 * itself never escapes) — `decodeURIComponent` already normalizes those to the same string
 * either way, so there is nothing ambiguous about them to reject. The whitespace check targets
 * exactly the one place `jobPathFromFullName` transforms its input beyond a straight decode.
 */
function jenkinsJobNameSegmentsFromCapturedPath(capturedPath: string): string[] | null {
  const withoutLeadingJob = capturedPath.startsWith(JOB_PATH_PREFIX)
    ? capturedPath.slice(JOB_PATH_PREFIX.length)
    : capturedPath;
  const rawSegments = withoutLeadingJob.split(JOB_PATH_PREFIX);
  const decoded: string[] = [];
  for (const seg of rawSegments) {
    let name: string;
    try {
      name = decodeURIComponent(seg);
    } catch {
      return null;
    }
    // A decoded segment containing "/" (from a percent-encoded slash, e.g. "%2F") would smuggle
    // an extra job-path level past the regex's per-segment character class when re-encoded by
    // `jobPathFromFullName` — reject it outright rather than let it re-split unexpectedly.
    if (name === "" || name.includes("/") || name !== name.trim() || ALL_DOTS_RE.test(name)) {
      return null;
    }
    decoded.push(name);
  }
  return decoded;
}

/**
 * Fetch and index ONE Jenkins build by its web URL. See `Syncable.fetchOne` for the contract: no
 * rate-limiter call, no egress append, no host-boundary check — those belong to the orchestrator
 * that calls this. This function's job is parse → call → map → upsert → return.
 *
 * `upsertJenkinsBuildRowIfNew` is a NO-OP — it returns `null` and writes nothing — when the passed
 * `lastSeen`/`floorMs` say the build was already covered by a previous periodic sync tick or
 * predates the connector's initial-sync depth window. A targeted fetch has neither concept — it
 * is not resuming a cursor, and "too old for periodic sync" is exactly the case fetch-on-miss
 * exists for — so this calls it with `lastSeen: 0` and `floorMs: 0`, which disables both skip
 * conditions for the overwhelming majority of real responses. But `num <= lastSeen` (0) still
 * fires for `number: 0`, and `modifiedAt < floorMs` (0) still fires for a negative timestamp — so
 * a `null` return here is not merely hypothetical, and MUST be treated as "nothing was written",
 * never as success: this function checks it and returns `not_found` rather than reporting
 * `indexed` for a row that does not exist.
 *
 * Below, `fetchOneBuild` checks the response body's shape (rejects `null`, non-object, and array
 * JSON) AND the presence of the `number` identity field BEFORE calling
 * `upsertJenkinsBuildRowIfNew` at all — both report `upstream_error`, distinct from this
 * function's own `null` return. So by the time `upsertJenkinsBuildRowIfNew` is actually called,
 * `br` is guaranteed to be a valid record with a numeric `number`, which narrows what a `null`
 * return from it can mean here to specifically "the build exists upstream but was not new to us"
 * (`num <= lastSeen` or `modifiedAt < floorMs`) — reported as `absent`, never `upstream_error`.
 */
type ParsedJenkinsBuildUrl = { readonly jobFullName: string; readonly num: number };

/**
 * Pure, synchronous, NETWORK-FREE parse of a Jenkins build URL. Single source of truth for "does
 * this URL match the shape `fetchOne` supports" — reused by `fetchOneBuild` (below) AND by
 * `jenkinsFetchOneUrlIsSupported` (the targeted-fetch orchestrator's pre-check,
 * `sync/targeted-fetch.ts`), so the two can never disagree about which URLs are supported.
 */
function parseJenkinsBuildUrl(url: string): ParsedJenkinsBuildUrl | null {
  const m = JENKINS_BUILD_URL_RE.exec(url);
  if (m === null) {
    return null;
  }
  const capturedJobPath = m[1] as string;
  const segments = jenkinsJobNameSegmentsFromCapturedPath(capturedJobPath);
  if (segments === null) {
    return null;
  }
  return { jobFullName: segments.join("/"), num: Number.parseInt(m[2] as string, 10) };
}

/**
 * Whether `parseJenkinsBuildUrl` accepts `url` — i.e. whether `fetchOne` would make an outbound
 * request for it. `sync/targeted-fetch.ts` calls this BEFORE appending an egress row, so a URL
 * shape `fetchOne` would decline never ledgers an `authorized` row for a call that provably never
 * left the machine (I29 Critical 2).
 */
export function jenkinsFetchOneUrlIsSupported(url: string): boolean {
  return parseJenkinsBuildUrl(url) !== null;
}

export async function fetchOneBuild(ctx: SyncContext, url: string): Promise<FetchOneResult> {
  const parsedUrl = parseJenkinsBuildUrl(url);
  if (parsedUrl === null) {
    return { status: "unsupported_url" };
  }
  const { jobFullName, num: requestedNum } = parsedUrl;

  const baseRaw = await ctx.getSecret("base_url");
  const user = await ctx.getSecret("username");
  const token = await ctx.getSecret("api_token");
  if (
    baseRaw === null ||
    baseRaw.trim() === "" ||
    user === null ||
    user.trim() === "" ||
    token === null ||
    token.trim() === ""
  ) {
    return { status: "not_found", reason: "no_credential" };
  }
  const base = stripTrailingSlashes(baseRaw);
  const auth = basicAuthHeader(user.trim(), token.trim());

  const jobRoot = jenkinsJobRoot(base, jobFullName);
  const buildApiUrl = `${jobRoot}/${String(requestedNum)}/api/json`;
  let bRes: Awaited<ReturnType<typeof jenkinsGetJson>>;
  try {
    // Bounds this single-item fetch so `POST /v1/items/fetch` can never hang on a stalled upstream
    // response — the ONE call site that supplies `jenkinsGetJson`'s optional `signal` (see its doc
    // comment above; the periodic sync's own calls pass none). Covers the body read inside
    // `jenkinsGetJson` too — an abort mid-stream rejects its `res.text()`, caught by this same
    // handler.
    bRes = await jenkinsGetJson(buildApiUrl, auth, AbortSignal.timeout(FETCH_ONE_TIMEOUT_MS));
  } catch {
    // A DNS/TLS/connect failure can carry the request URL — which embeds the Vault-stored
    // `base_url` — in its message. Swallow it entirely rather than let it propagate.
    return { status: "not_found", reason: "unreachable" };
  }
  if (!bRes.ok) {
    return fetchOneMissForResponse(bRes.status);
  }
  if (bRes.json === null || typeof bRes.json !== "object" || Array.isArray(bRes.json)) {
    return { status: "not_found", reason: "upstream_error" };
  }
  const br = bRes.json as Record<string, unknown>;
  // The returned itemId MUST reflect the row `upsertJenkinsBuildRowIfNew` actually writes, which
  // keys off the API response's own `number` field — never the raw regex capture from the
  // caller's URL (which can differ from it — leading zeros, etc.). Checked explicitly here,
  // ahead of the call, so a response missing `number` is distinguishable (`upstream_error`) from
  // a build that is genuinely already-seen/stale (`upserted === null` below, `absent`) — both
  // otherwise return `null` from `upsertJenkinsBuildRowIfNew` and would be indistinguishable.
  if (numberField(br, "number") === undefined) {
    return { status: "not_found", reason: "upstream_error" };
  }
  // Fallback `url` serves the same PURPOSE `syncJenkinsJobBuilds` uses `job.url` for — if the
  // build response itself omits its `url` field, `upsertJenkinsBuildRowIfNew` falls back to
  // whatever `job.url` was passed instead of leaving `url`/`canonicalUrl` (and therefore
  // `resolve_key`) null, which would be an indexed-but-unresolvable row the fetch-on-miss loop
  // could never converge on. But it is NOT the same VALUE: `syncJenkinsJobBuilds`'s `job.url` is
  // the job's own root URL (`<jobRoot>/`, with no build number — that's all the periodic listing
  // API hands it), whereas this constructs the actual per-build URL (`<jobRoot>/<n>/`), which is
  // more precise and is what a browser resolving this exact build would have.
  const fallbackUrl = `${jobRoot}/${String(requestedNum)}/`;
  const upserted = upsertJenkinsBuildRowIfNew(
    ctx,
    { fullName: jobFullName, url: fallbackUrl },
    br,
    0,
    0,
    Date.now(),
    url,
  );
  // A `null` return means NOTHING was written (see the docstring above) — the row does not exist,
  // so this must report `not_found`. By this point `br` is already known to be a valid record
  // with a numeric `number` (checked above), so a `null` here specifically means the build was
  // already covered by a previous sync or predates the initial-sync depth window — genuinely
  // `absent`, not an upstream fault. The returned itemId is built from `num` on the successful
  // result, which is the API response's own `number` field, never the raw regex capture from the
  // caller's URL (which can differ from it — leading zeros, etc.).
  if (upserted === null) {
    return { status: "not_found", reason: "absent" };
  }
  return {
    status: "indexed",
    itemId: itemPrimaryKey(SERVICE_ID, jenkinsBuildExternalId(jobFullName, upserted.num)),
  };
}
