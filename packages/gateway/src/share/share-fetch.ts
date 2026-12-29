import type { Database } from "bun:sqlite";
import { recordShareEgress } from "../egress/share-egress.ts";
import { orAborted } from "../util/or-aborted.ts";
import { readBodyCapped } from "../util/read-body-capped.ts";
import { type SafeFetchDeps, safeFetch, safeFetchFollowing } from "../util/safe-fetch.ts";
import type { ShareFile } from "./share-format.ts";

/** How long an endpoint may take: the name lookup, every redirect hop and the body together. */
const TIMEOUT_MS = 30_000;

/** Far above any real share (at most 200 turns and 1,000 tool calls). */
const MAX_SHARE_BYTES = 64 * 1024 * 1024;

export interface ShareFetchDeps {
  readonly db: Database;
  readonly now: () => number;
  /** The resolver and `fetch` to use. Tests supply them; production leaves it out. */
  readonly http?: SafeFetchDeps;
  /** Tests shorten these; production leaves it out. */
  readonly limits?: { readonly timeoutMs?: number; readonly maxBytes?: number };
}

/** Runs `work` until the time limit, also when it waits for something that ignores the signal. */
async function inTime<T>(
  url: string,
  deps: ShareFetchDeps,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.timeout(deps.limits?.timeoutMs ?? TIMEOUT_MS);
  try {
    return await orAborted(work(signal), signal);
  } catch (e) {
    if (!signal.aborted) throw e;
    throw new Error(`${new URL(url).host} did not answer in time`, { cause: e });
  }
}

/**
 * Posts an approved, signed share to the address under `[share.http_sink]`, after its egress row (I29).
 *
 * A redirect is returned, not followed: it would take the share and the token elsewhere, or drop the body and
 * answer 200. `headers` are checked before anything else, so one that HTTP does not allow makes no row either.
 */
export async function sendShare(
  req: {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly share: ShareFile;
    readonly json: string;
  },
  deps: ShareFetchDeps,
): Promise<Response> {
  const headers = new Headers(req.headers);
  return await inTime(req.url, deps, (signal) =>
    safeFetch(
      req.url,
      { method: "POST", headers, body: req.json, redirect: "manual", signal },
      {
        ...deps.http,
        beforeRequest: (url) =>
          recordShareEgress(
            deps.db,
            {
              method: "share.http.send",
              host: url.host,
              contentHash: req.share.contentHash,
              kind: req.share.body.kind,
              bytes: Buffer.byteLength(req.json),
            },
            deps.now(),
          ),
      },
    ),
  );
}

/**
 * Reads the file at a web address the caller named, with one egress row before each request (I29). Every
 * redirect hop passes the address checks before it is contacted.
 */
export async function readShareAt(url: string, deps: ShareFetchDeps): Promise<Uint8Array> {
  const maxBytes = deps.limits?.maxBytes ?? MAX_SHARE_BYTES;
  let hop = 0;
  return await inTime(url, deps, async (signal) => {
    const res = await safeFetchFollowing(
      url,
      { signal },
      {
        ...deps.http,
        beforeRequest: (at) => {
          recordShareEgress(deps.db, { method: "share.http.read", host: at.host, hop }, deps.now());
          hop += 1;
        },
      },
    );
    const bytes = await readBodyCapped(res, maxBytes, signal);
    if (bytes === null) {
      throw new Error(
        `the file at ${new URL(url).host} is over ${maxBytes} bytes: too large for a share`,
      );
    }
    return bytes;
  });
}
