/** The live reads of what each channel serves. */

import { classifyReadFailure, runGh } from "../_gh-audit.ts";
import {
  parseBrewVersion,
  parseLinuxVersion,
  parseScoopVersion,
  resolveWingetCoverage,
  wingetDirPath,
} from "./channel-versions.ts";
import type { ChannelReading } from "./evaluate-train.ts";
import type { ChannelSpec } from "./train-manifest.ts";

/** Decode a GitHub contents API base64 `.content` envelope to UTF-8 text. */
export function decodeContents(base64Envelope: string): string {
  return Buffer.from(base64Envelope.replace(/\s/g, ""), "base64").toString("utf8");
}

/**
 * The linux channel's version, from the apt index users actually fetch. It must not come from
 * `linux-repo`'s Git branch: in `actions` deploy mode that branch no longer changes on a release,
 * so reading it would report a lag that does not exist and miss one that does. The served index
 * is right in either mode. Bounded like the npm read; a timeout or 5xx is transient, not staleness.
 */
export async function readServedLinuxChannel(
  url: string,
  fetchIndex: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<ChannelReading> {
  try {
    const res = await fetchIndex(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      return {
        kind: "linux",
        status: classifyReadFailure(res.status),
        version: null,
        covered: null,
      };
    }
    return {
      kind: "linux",
      status: "read",
      version: parseLinuxVersion(await res.text()),
      covered: null,
    };
  } catch {
    return { kind: "linux", status: "indeterminate", version: null, covered: null };
  }
}

/** winget coverage: is `publishedVersion` merged as a manifest dir, or PR-open? */
function readWingetChannel(ch: ChannelSpec, publishedVersion: string | null): ChannelReading {
  // Nothing published yet => nothing for winget to be behind.
  if (!publishedVersion) return { kind: "winget", status: "read", version: null, covered: true };
  const dirRes = runGh([
    "gh",
    "api",
    `repos/${ch.wingetRepo}/contents/${wingetDirPath(ch.package ?? "", publishedVersion)}`,
    "--jq",
    "length",
  ]);
  const dir = dirRes.ok ? true : classifyReadFailure(dirRes.httpStatus) === "absent" ? false : null;
  let pr: boolean | null = false;
  if (dir !== true) {
    const prRes = runGh([
      "gh",
      "pr",
      "list",
      "--repo",
      ch.wingetRepo ?? "",
      "--state",
      "open",
      "--search",
      `in:title ${ch.package} ${publishedVersion}`,
      "--json",
      "number",
      "--jq",
      "length",
    ]);
    pr = prRes.ok ? Number(prRes.stdout.trim()) > 0 : null;
  }
  const { status, covered } = resolveWingetCoverage(dir, pr);
  return { kind: "winget", status, version: null, covered };
}

/** Read one channel's live version (or winget coverage). Public reads only. */
export async function readChannel(
  ch: ChannelSpec,
  publishedVersion: string | null,
): Promise<ChannelReading> {
  if (ch.kind === "winget") return readWingetChannel(ch, publishedVersion);
  if (ch.kind === "linux") return readServedLinuxChannel(ch.url ?? "");

  const res = runGh(["gh", "api", `repos/${ch.repo}/contents/${ch.path}`, "--jq", ".content"]);
  if (!res.ok) {
    return {
      kind: ch.kind,
      status: classifyReadFailure(res.httpStatus),
      version: null,
      covered: null,
    };
  }
  const text = decodeContents(res.stdout);
  const version = ch.kind === "brew" ? parseBrewVersion(text) : parseScoopVersion(text);
  return { kind: ch.kind, status: "read", version, covered: null };
}
