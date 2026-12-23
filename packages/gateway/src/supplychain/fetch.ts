/**
 * The supply-chain sync's only way to the network (I70, static D56). The caller names a path, never
 * a host; no redirect is followed; a reply is read up to a cap and a request ends at its timeout.
 * The GitHub token goes to api.github.com alone.
 */
import { GithubStyleHeaders } from "../connectors/_lib/rate-limit-observer.ts";
import { penaliseForRetryAfter } from "../connectors/retry-after.ts";
import {
  RateLimitError,
  retryAfterDateFromHeader,
  type SyncContext,
  UnauthenticatedError,
} from "../sync/types.ts";
import { AnswerGap, GAPS, StepGap } from "./gaps.ts";
import type { RegistryEcosystem } from "./package-url.ts";
import { decodeSnappy } from "./snappy.ts";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** The real network; tests give their own. */
export const networkFetch: FetchLike = (url, init) => fetch(url, init);

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  /** Empty unless the status is 200 or 201. */
  readonly body: Uint8Array;
}

export const GITHUB_API = "https://api.github.com";
const REGISTRY: Readonly<Record<RegistryEcosystem, string>> = {
  npm: "https://registry.npmjs.org",
  pypi: "https://pypi.org",
};
/** Where GitHub was seen to keep attestation bundles and package reports, in that order. */
const BLOB_HOSTS: readonly string[] = [
  "tmaproduction.blob.core.windows.net",
  "dgpproduction.blob.core.windows.net",
];
const BLOB_SUFFIX = ".githubusercontent.com";

const REQUEST_TIMEOUT_MS = 30_000;
export const SBOM_TIMEOUT_MS = 120_000;
const JSON_MAX_BYTES = 8_000_000;
export const SBOM_MAX_BYTES = 32_000_000;
export const BUNDLE_MAX_BYTES = 1_000_000;
const SNAPPY_MAX_BYTES = 256_000;

interface Limits {
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
}

async function readCapped(res: Response, maxBytes: number, from: string): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new AnswerGap(GAPS.tooLarge(from));
    chunks.push(chunk);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** A plain JSON bundle, not a raw Snappy one. */
const isJsonObject = (body: Uint8Array): boolean => body[0] === 0x7b;

export function parseJson(body: Uint8Array, from: string): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new AnswerGap(GAPS.unreadable(from));
  }
}

/** `work`, or the signal's reason as soon as it is aborted; `work` itself goes on to its end. */
async function orAborted(work: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

const RESET_MAX_MS = 3_600_000;

/** When GitHub takes requests again: `retry-after`, else the reset of a used-up quota, else in a minute. */
function retryAt(headers: Headers): Date {
  const after = headers.get("retry-after");
  const quota = after === null ? new GithubStyleHeaders().observe(headers) : null;
  const ahead = (quota?.resetAtMs ?? 0) - Date.now();
  if (quota?.remaining === 0 && ahead > 0)
    return new Date(Date.now() + Math.min(ahead, RESET_MAX_MS));
  return retryAfterDateFromHeader(after, 60);
}

export interface SupplyChainClient {
  /** `path` starts with `/`; every variable part of it is already encoded. */
  github(path: string, limits?: Limits): Promise<Reply>;
  /** A file GitHub keeps on its storage: no token is sent. */
  githubBlob(url: string, limits: Limits): Promise<Uint8Array>;
  /** An attestation bundle on GitHub's storage, raw Snappy or plain JSON. */
  githubBundle(url: string): Promise<Uint8Array>;
  registry(type: RegistryEcosystem, path: string, accept?: string): Promise<Reply>;
}

export interface ClientDeps {
  readonly ctx: SyncContext;
  readonly token: string;
  readonly signal: AbortSignal;
  /** Records that this run asks a registry; a throw stops the request (I29). */
  readonly appendEvidenceEgress: (destination: string) => void;
  readonly fetch: FetchLike;
}

export function supplyChainClient(deps: ClientDeps): SupplyChainClient {
  const recorded = new Set<RegistryEcosystem>();

  const request = async (
    url: string,
    from: string,
    headers: Record<string, string>,
    { maxBytes = JSON_MAX_BYTES, timeoutMs = REQUEST_TIMEOUT_MS }: Limits = {},
  ): Promise<Reply> => {
    const signal = AbortSignal.any([deps.signal, AbortSignal.timeout(timeoutMs)]);
    try {
      const res = await deps.fetch(url, { headers, redirect: "manual", signal });
      const whole = res.status === 200 || res.status === 201;
      const body = whole ? await readCapped(res, maxBytes, from) : new Uint8Array();
      if (!whole) await res.body?.cancel();
      return { status: res.status, headers: res.headers, body };
    } catch (e) {
      deps.signal.throwIfAborted();
      if (e instanceof StepGap) throw e;
      throw new StepGap(GAPS.unreachable(from));
    }
  };

  const githubBlob: SupplyChainClient["githubBlob"] = async (address, limits) => {
    const url = URL.parse(address);
    const host = url?.hostname ?? "";
    const known = BLOB_HOSTS.includes(host) || host.endsWith(BLOB_SUFFIX);
    const plain = url?.protocol === "https:" && url.port === "" && url.username === "";
    if (url === null || !known || !plain || url.password !== "") {
      throw new StepGap(GAPS.otherHost(host || "an address that is not a URL"));
    }
    const reply = await request(url.href, "GitHub's storage", {}, limits);
    if (reply.status !== 200) throw new StepGap(GAPS.status("GitHub's storage", reply.status));
    return reply.body;
  };

  return {
    async github(path, limits) {
      // Another GitHub sync can hold the limiter through a long pause; a stop does not wait for it.
      await orAborted(deps.ctx.rateLimiter.acquire("github"), deps.signal);
      const headers = {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        Authorization: `Bearer ${deps.token}`,
      };
      const reply = await request(`${GITHUB_API}${path}`, "GitHub", headers, limits);
      if (reply.status === 401) throw new UnauthenticatedError();
      const limited =
        reply.headers.get("x-ratelimit-remaining") === "0" || reply.headers.has("retry-after");
      if (reply.status === 429 || (reply.status === 403 && limited)) {
        penaliseForRetryAfter(deps.ctx, "github", new Response(null, { headers: reply.headers }));
        throw new RateLimitError(retryAt(reply.headers));
      }
      return reply;
    },
    githubBlob,
    async githubBundle(url) {
      const body = await githubBlob(url, { maxBytes: BUNDLE_MAX_BYTES });
      if (isJsonObject(body)) return body;
      if (body.byteLength > SNAPPY_MAX_BYTES)
        throw new AnswerGap(GAPS.tooLarge("GitHub's storage"));
      try {
        return decodeSnappy(body, BUNDLE_MAX_BYTES);
      } catch {
        throw new AnswerGap(GAPS.unreadable("GitHub's storage"));
      }
    },
    async registry(type, path, accept = "application/json") {
      if (!recorded.has(type)) {
        try {
          deps.appendEvidenceEgress(type === "npm" ? "npm_registry" : "pypi");
        } catch {
          throw new StepGap(GAPS.registryRecord);
        }
        recorded.add(type);
      }
      const from = type === "npm" ? "npm" : "PyPI";
      const reply = await request(`${REGISTRY[type]}${path}`, from, { Accept: accept });
      if (reply.status === 429 || reply.status >= 500) {
        throw new StepGap(GAPS.status(from, reply.status));
      }
      return reply;
    },
  };
}
