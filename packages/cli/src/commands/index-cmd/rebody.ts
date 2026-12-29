/** `nimbus index rebody`: what it will re-fetch, the flags that bound it, and the job itself. */

import type { IPCClient } from "../../ipc-client/index.ts";
import { flagValueAfter } from "../../lib/flag-parsing.ts";
import { streamJob } from "../../lib/stream-job.ts";
import { withGatewayIpc } from "../../lib/with-gateway-ipc.ts";
import { takeBool } from "./flags.ts";
import {
  printRebodySummaryJson,
  printRebodySummaryText,
  type RebodyDonePayload,
} from "./rebody-report.ts";

interface RebodyOptions {
  service?: string;
  type?: string;
  limit?: number;
  sinceDays?: number;
}

/** A flag that bounds outbound traffic: absent is fine, anything but a positive integer is refused. */
function parseStrictPositive(
  raw: string | undefined,
  refusal: (given: string) => string,
): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) throw new Error(refusal(raw));
  return n;
}

/**
 * Unlike `reembed`'s `--limit` (bounds a local CPU recompute — safe to
 * silently drop if malformed), `rebody`'s `--limit` bounds how many
 * connectors get an unbounded full-account network re-walk. The gateway RPC
 * (`parseRebodyParams` in `ipc/index-rebody-rpc.ts`) rejects a malformed
 * value with rpc code -32602 rather than ignoring it, and the CLI must not
 * even send one — so validate client-side and fail loudly before any IPC
 * round-trip.
 */
function parseRebodyLimit(raw: string | undefined): number | undefined {
  return parseStrictPositive(
    raw,
    (given) =>
      `--limit must be a positive integer (got "${given}"). A malformed limit is rejected, not ` +
      `ignored, because it bounds how many connectors get a full-account network re-walk.`,
  );
}

/**
 * Like `--limit`, `--since` bounds real outbound API traffic — it widens the
 * connector's cold-start window from its built-in 30 days, so a malformed
 * value is rejected client-side rather than silently becoming the default
 * walk. Honored only by connectors that opt in by reading
 * `SyncContext.historyFloorMs`; every other connector ignores it.
 */
function parseRebodySince(raw: string | undefined): number | undefined {
  return parseStrictPositive(
    raw,
    (given) =>
      `--since must be a positive integer number of days (got "${given}"). It widens how far back ` +
      `a connector re-walks, so a malformed value is rejected, not ignored.`,
  );
}

function parseRebodyOptions(args: string[]): RebodyOptions {
  const service = flagValueAfter(args, "--service");
  const type = flagValueAfter(args, "--type");
  const limit = parseRebodyLimit(flagValueAfter(args, "--limit"));
  const sinceDays = parseRebodySince(flagValueAfter(args, "--since"));
  const opts: RebodyOptions = {};
  if (service !== undefined) opts.service = service;
  if (type !== undefined) opts.type = type;
  if (limit !== undefined) opts.limit = limit;
  if (sinceDays !== undefined) opts.sinceDays = sinceDays;
  return opts;
}

function printPlannedRebody(p: RebodyOptions): void {
  console.log(`Planned rebody:`);
  if (p.service !== undefined) console.log(`  service = ${p.service}`);
  if (p.type !== undefined) console.log(`  type    = ${p.type}`);
  if (p.limit !== undefined) console.log(`  limit   = ${String(p.limit)}`);
  if (p.sinceDays !== undefined) {
    console.log(`  since   = ${String(p.sinceDays)} days`);
    // A fat-fingered `--since 36500` is well-formed and would be honoured, so
    // it cannot be rejected — but it should not pass silently either. The
    // gateway separately rejects a window reaching before 1970.
    if (p.sinceDays > 3650) {
      console.log(
        `  note: ${String(p.sinceDays)} days is over 10 years of history — expect a long ` +
          `re-walk and heavy API usage. Ctrl-C now if that was a typo.`,
      );
    }
  }
  console.log(
    "rebody re-fetches indexed depth (item bodies, and connector metadata such as Jira/Linear " +
      "status and dates) by clearing a connector's sync watermark and letting it re-sync — this " +
      "is real outbound API traffic, potentially tens of thousands of requests for a full-scan " +
      "connector (e.g. Notion). Bounded-window connectors default to roughly the last 30 days; " +
      "pass --since <days> to widen that for connectors that opt in; others keep their own " +
      "initial depth.",
  );
  console.log(
    "Re-run with --yes to execute, or --dry-run to see the per-service pending counts first.",
  );
}

function streamRebody(
  c: IPCClient,
  params: Record<string, unknown>,
  isJson: boolean,
): Promise<RebodyDonePayload> {
  return streamJob<RebodyDonePayload>(
    c,
    { method: "index.rebody", params },
    {
      progressMethod: "index.rebodyProgress",
      doneMethod: "index.rebodyDone",
      errorMethod: "index.rebodyError",
      onProgress: (n: unknown) => {
        const p = n as { done: number; total: number; service: string };
        if (!isJson) {
          console.log(`progress: ${String(p.done)}/${String(p.total)} (${p.service})`);
        }
      },
    },
  );
}

export async function runRebody(args: string[]): Promise<void> {
  const opts = parseRebodyOptions(args);
  const dryRun = takeBool(args, "--dry-run");
  const yes = takeBool(args, "--yes");
  const isJson = takeBool(args, "--json");

  if (!dryRun && !yes) {
    printPlannedRebody(opts);
    return;
  }

  const params: Record<string, unknown> = { dryRun };
  if (opts.service !== undefined) params["service"] = opts.service;
  if (opts.type !== undefined) params["type"] = opts.type;
  if (opts.limit !== undefined) params["limit"] = opts.limit;
  if (opts.sinceDays !== undefined) params["sinceDays"] = opts.sinceDays;

  const summary = await withGatewayIpc((c) => streamRebody(c, params, isJson));
  if (isJson) {
    printRebodySummaryJson(summary);
  } else {
    printRebodySummaryText(summary, opts.sinceDays);
  }
}
