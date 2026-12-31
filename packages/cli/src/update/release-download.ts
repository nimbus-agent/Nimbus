/**
 * Phase 9 slice 7b: the three small files `nimbus update` reads from a release, and the latest
 * release's tag. Every request is bounded (time and size); only https is accepted unless a test
 * injects its own base through `allowHttpLoopback` (never an environment variable).
 */

export const RELEASE_BASE = "https://github.com/nimbus-agent/Nimbus";
const MAX_BYTES = 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface ReleaseSource {
  readonly base: string;
  readonly fetch: FetchLike;
  /** Tests only: accept `http://127.0.0.1`/`localhost` bases. */
  readonly allowHttpLoopback?: boolean;
}

export function checkBase(source: ReleaseSource): void {
  const url = new URL(source.base);
  if (url.protocol === "https:") return;
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (source.allowHttpLoopback === true && url.protocol === "http:" && loopback) return;
  throw new Error(`refusing a release source that is not https: ${source.base}`);
}

/** The latest stable release's tag, from the `/releases/latest` redirect (no GitHub API quota). */
export async function resolveLatestTag(source: ReleaseSource): Promise<string> {
  checkBase(source);
  const res = await source.fetch(`${source.base}/releases/latest`, {
    redirect: "manual",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  const location = res.headers.get("location") ?? "";
  const tag = location.split("/").pop() ?? "";
  if (res.status < 300 || res.status >= 400 || !STABLE_TAG.test(tag)) {
    throw new Error(`could not resolve the latest release (HTTP ${res.status})`);
  }
  return tag;
}

/** One release file, read in full but never past 1 MiB. */
export function downloadReleaseFile(
  source: ReleaseSource,
  tag: string,
  name: string,
): Promise<Uint8Array> {
  return downloadBounded(source, `download/${tag}`, name, tag);
}

/** The same, from whichever release is the latest. */
export function downloadLatestReleaseFile(
  source: ReleaseSource,
  name: string,
): Promise<Uint8Array> {
  return downloadBounded(source, "latest/download", name, "the latest release");
}

async function downloadBounded(
  source: ReleaseSource,
  folder: string,
  name: string,
  from: string,
): Promise<Uint8Array> {
  checkBase(source);
  const res = await source.fetch(`${source.base}/releases/${folder}/${name}`, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok || res.body === null) {
    throw new Error(`could not download ${name} from ${from} (HTTP ${res.status})`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new Error(`${name} is larger than ${MAX_BYTES} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** -1, 0 or 1. A pre-release sorts before its release (`1.2.3-rc.1` < `1.2.3`). */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = "", pre] = v.replace(/^v/, "").split("-", 2);
    const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { nums, pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre < y.pre ? -1 : 1;
}
