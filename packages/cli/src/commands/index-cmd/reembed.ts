/** `nimbus index reembed`: plan, stream the job, report it. */

import type { IPCClient } from "../../ipc-client/index.ts";
import { flagValueAfter } from "../../lib/flag-parsing.ts";
import { streamJob } from "../../lib/stream-job.ts";
import { withGatewayIpc } from "../../lib/with-gateway-ipc.ts";
import { takeBool } from "./flags.ts";

type ReembedSummary = {
  jobId: string;
  succeeded: number;
  skipped: number;
  durationMs: number;
  planned?: number;
  dryRun?: boolean;
};

interface ReembedOptions {
  model: string;
  itemType?: string;
  service?: string;
  limit?: number;
  batchSize?: number;
}

function parseInteger(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function printPlannedAction(p: ReembedOptions): void {
  console.log(`Planned reembed:`);
  console.log(`  model      = ${p.model}`);
  if (p.itemType !== undefined) console.log(`  item-type  = ${p.itemType}`);
  if (p.service !== undefined) console.log(`  service    = ${p.service}`);
  if (p.limit !== undefined) console.log(`  limit      = ${String(p.limit)}`);
  if (p.batchSize !== undefined) console.log(`  batch-size = ${String(p.batchSize)}`);
  console.log("Re-run with --yes to execute, or --dry-run to compute the candidate count.");
}

function parseReembedOptions(args: string[]): ReembedOptions {
  const model = flagValueAfter(args, "--model");
  if (model === undefined || model === "") {
    throw new Error(
      "Usage: nimbus index reembed --model <id> [--item-type <key>] [--service <name>] [--limit N] [--batch-size N] [--dry-run] [--yes] [--json]",
    );
  }
  const opts: ReembedOptions = { model };
  const itemType = flagValueAfter(args, "--item-type");
  const service = flagValueAfter(args, "--service");
  const limit = parseInteger(flagValueAfter(args, "--limit"));
  const batchSize = parseInteger(flagValueAfter(args, "--batch-size"));
  if (itemType !== undefined) opts.itemType = itemType;
  if (service !== undefined) opts.service = service;
  if (limit !== undefined) opts.limit = limit;
  if (batchSize !== undefined) opts.batchSize = batchSize;
  return opts;
}

function streamReembed(
  c: IPCClient,
  params: Record<string, unknown>,
  isJson: boolean,
): Promise<ReembedSummary> {
  return streamJob<ReembedSummary>(
    c,
    { method: "index.reembed", params },
    {
      progressMethod: "index.reembedProgress",
      doneMethod: "index.reembedDone",
      errorMethod: "index.reembedError",
      onProgress: (n: unknown) => {
        const p = n as { done: number; total: number; skipped: number };
        if (!isJson) {
          console.log(
            `progress: ${String(p.done)}/${String(p.total)} (skipped ${String(p.skipped)})`,
          );
        }
      },
    },
  );
}

function printReembedSummaryJson(summary: ReembedSummary): void {
  console.log(JSON.stringify(summary));
}

function printReembedSummaryText(summary: ReembedSummary): void {
  if (summary.dryRun === true) {
    console.log(`Dry run: ${String(summary.planned ?? 0)} item(s) would be reembedded.`);
  } else {
    console.log(
      `Reembedded ${String(summary.succeeded)} item(s); skipped ${String(summary.skipped)} ` +
        `(${String(summary.durationMs)} ms).`,
    );
  }
}

export async function runReembed(args: string[]): Promise<void> {
  const opts = parseReembedOptions(args);
  const dryRun = takeBool(args, "--dry-run");
  const yes = takeBool(args, "--yes");
  const isJson = takeBool(args, "--json");

  if (!dryRun && !yes) {
    printPlannedAction(opts);
    return;
  }

  const params: Record<string, unknown> = { model: opts.model, dryRun };
  if (opts.itemType !== undefined) params["itemType"] = opts.itemType;
  if (opts.service !== undefined) params["service"] = opts.service;
  if (opts.limit !== undefined) params["limit"] = opts.limit;
  if (opts.batchSize !== undefined) params["batchSize"] = opts.batchSize;

  const summary = await withGatewayIpc((c) => streamReembed(c, params, isJson));
  if (isJson) {
    printReembedSummaryJson(summary);
  } else {
    printReembedSummaryText(summary);
  }
}
