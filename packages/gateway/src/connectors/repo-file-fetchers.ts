// Phase 8 S1b: the GitHub and GitLab fetchers of the repo-file pass (`servicecatalog/repo-file-fetch.ts`).
// Each reads ONE allowlisted path at the default branch over the REST API the sync already uses,
// same-origin redirects only. The file's size is read from the JSON before its content is decoded, so
// an over-cap file is never decoded or stored; a non-file or non-UTF-8 body is an `error`. GitHub's 401
// is the sync's `UnauthenticatedError` (as its PR-file pass); GitLab's 401/403 is an `error` row, since
// `gitlab-sync.ts` keeps side passes out of the connector's credential health. A 429 (and GitHub's
// rate-limit 403, via `rateLimitCheck`) is a `RateLimitError`.

import {
  type FetchedFile,
  REPO_FILE_MAX_BYTES,
  type RepoFileFetcher,
  type RepoProbeAnswer,
} from "../servicecatalog/repo-file-fetch.ts";
import { RateLimitError, retryAfterDateFromHeader, UnauthenticatedError } from "../sync/types.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** The JSON body of a contents / files response, decoded when it is one small UTF-8 file. */
function decodeFileBody(body: unknown, requireFileType: boolean): FetchedFile {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { kind: "error", detail: "not a file" };
  }
  const o = body as Record<string, unknown>;
  if (requireFileType && o["type"] !== "file") return { kind: "error", detail: "not a file" };
  const size = o["size"];
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
    return { kind: "error", detail: "no size" };
  }
  if (size > REPO_FILE_MAX_BYTES) return { kind: "over_cap", sizeBytes: size };
  if (o["encoding"] !== "base64" || typeof o["content"] !== "string") {
    return { kind: "error", detail: "unexpected encoding" };
  }
  try {
    const content = UTF8.decode(Buffer.from(o["content"], "base64"));
    // Valid UTF-8 is not yet text: a NUL byte marks binary content.
    if (content.includes(String.fromCodePoint(0)))
      return { kind: "error", detail: "binary content" };
    return { kind: "found", content, sizeBytes: size };
  } catch {
    return { kind: "error", detail: "not UTF-8 text" };
  }
}

async function get(
  url: string,
  headers: Record<string, string>,
  fetchImpl: FetchImpl,
): Promise<Response | { readonly failed: string }> {
  try {
    return await fetchSameOriginOnly(url, { headers }, fetchImpl);
  } catch {
    // Never the error's message: a DNS/TLS/redirect rejection can carry the request URL, which embeds
    // the Vault-stored API base (`gitlab-sync.ts` states the same rule for its own fetches).
    return { failed: "request failed" };
  }
}

async function jsonOf(res: Response): Promise<unknown> {
  try {
    return JSON.parse(await res.text()) as unknown;
  } catch {
    return null;
  }
}

export function githubRepoFileFetcher(deps: {
  readonly restRoot: string;
  readonly pat: string;
  readonly fetchImpl: FetchImpl;
  /** The sync's own rate-limit check (`throwGithubRateLimitErrorIfApplicable`). */
  readonly rateLimitCheck: (res: Response) => void;
}): RepoFileFetcher {
  return async (providerId, path) => {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const res = await get(
      `${deps.restRoot}/repos/${providerId}/contents/${encoded}`,
      {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        Authorization: `Bearer ${deps.pat}`,
      },
      deps.fetchImpl,
    );
    if ("failed" in res) return { kind: "error", detail: res.failed };
    if (res.status === 401) throw new UnauthenticatedError("GitHub repository file: 401");
    deps.rateLimitCheck(res);
    if (res.status === 404) return { kind: "missing" };
    if (!res.ok) return { kind: "error", detail: `HTTP ${String(res.status)}` };
    return decodeFileBody(await jsonOf(res), true);
  };
}

export function gitlabRepoFileFetcher(deps: {
  readonly apiBase: string;
  readonly pat: string;
  readonly fetchImpl: FetchImpl;
}): RepoFileFetcher {
  return async (providerId, path) => {
    // Dots encoded too, as `gitlab-files.ts` does: GitLab reads `.yaml` in a path as a format suffix.
    const encodedPath = encodeURIComponent(path).replaceAll(".", "%2E");
    const res = await get(
      `${deps.apiBase}/projects/${encodeURIComponent(providerId)}/repository/files/${encodedPath}?ref=HEAD`,
      { "PRIVATE-TOKEN": deps.pat },
      deps.fetchImpl,
    );
    if ("failed" in res) return { kind: "error", detail: res.failed };
    if (res.status === 429) {
      throw new RateLimitError(
        retryAfterDateFromHeader(res.headers.get("retry-after"), 60),
        "GitLab repository file: rate limited (429)",
      );
    }
    if (res.status === 401 || res.status === 403) return { kind: "error", detail: "unauthorized" };
    if (res.status === 404) return { kind: "missing" };
    if (!res.ok) return { kind: "error", detail: `HTTP ${String(res.status)}` };
    return decodeFileBody(await jsonOf(res), false);
  };
}

/** 200 = reachable, 404 = not found; anything else (a 5xx, a 403) cannot tell, so nothing is recorded. */
function probeAnswer(status: number): RepoProbeAnswer {
  if (status === 404) return "not_found";
  return status >= 200 && status < 300 ? "ok" : "unknown";
}

/** Whether a GitHub repository is reachable with this token: `GET /repos/{id}`, 404 = not found. */
export function githubRepoProbe(deps: {
  readonly restRoot: string;
  readonly pat: string;
  readonly fetchImpl: FetchImpl;
  readonly rateLimitCheck: (res: Response) => void;
}): (providerId: string) => Promise<RepoProbeAnswer> {
  return async (providerId) => {
    const res = await get(
      `${deps.restRoot}/repos/${providerId}`,
      {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        Authorization: `Bearer ${deps.pat}`,
      },
      deps.fetchImpl,
    );
    if ("failed" in res) return "unknown";
    if (res.status === 401) throw new UnauthenticatedError("GitHub repository: 401");
    deps.rateLimitCheck(res);
    return probeAnswer(res.status);
  };
}

/** Whether a GitLab project is reachable with this token: `GET /projects/{id}`, 404 = not found. */
export function gitlabRepoProbe(deps: {
  readonly apiBase: string;
  readonly pat: string;
  readonly fetchImpl: FetchImpl;
}): (providerId: string) => Promise<RepoProbeAnswer> {
  return async (providerId) => {
    const res = await get(
      `${deps.apiBase}/projects/${encodeURIComponent(providerId)}`,
      { "PRIVATE-TOKEN": deps.pat },
      deps.fetchImpl,
    );
    if ("failed" in res) return "unknown";
    if (res.status === 429) {
      throw new RateLimitError(
        retryAfterDateFromHeader(res.headers.get("retry-after"), 60),
        "GitLab project: rate limited (429)",
      );
    }
    return probeAnswer(res.status);
  };
}
