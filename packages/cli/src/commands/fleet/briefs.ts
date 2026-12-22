/** `fleet briefs`, `show` and `digest`: reading what the fleet has produced. */

import type { FleetBriefsArgs, FleetShowArgs, ParsedFleetArgs } from "./args.ts";
import { FLEET_EXIT_CODES } from "./exit-codes.ts";
import type {
  FleetBriefSummaryShape,
  FleetDigestResultShape,
  FleetIpc,
  OutcomeSink,
} from "./wire-types.ts";

export async function runBriefs(
  c: FleetIpc,
  a: FleetBriefsArgs,
  sink: OutcomeSink,
): Promise<number> {
  const params: Record<string, unknown> = {};
  if (a.limit !== undefined) params["limit"] = a.limit;
  if (a.job !== undefined) params["jobId"] = a.job;
  if (a.subject !== undefined) params["subjectKey"] = a.subject;
  const r = (await c.call("fleet.briefs", params)) as {
    briefs: readonly FleetBriefSummaryShape[];
  };
  if (a.json) {
    sink.out(`${JSON.stringify(r)}\n`);
    return FLEET_EXIT_CODES.ok;
  }
  if (r.briefs.length === 0) {
    sink.out("no fleet briefs\n");
    return FLEET_EXIT_CODES.ok;
  }
  for (const b of r.briefs) {
    // A config-named job's subject IS the job, so the column is shown only when it adds something —
    // which also keeps every pre-sweep output line byte-identical.
    const subject = b.subjectKey == null || b.subjectKey === b.jobId ? "" : `  [${b.subjectKey}]`;
    sink.out(
      `${b.id}  ${b.jobId}${subject}  ${b.agentMethod}  ${new Date(b.createdAt).toISOString()}\n`,
    );
  }
  return FLEET_EXIT_CODES.ok;
}

export async function runShow(c: FleetIpc, a: FleetShowArgs, sink: OutcomeSink): Promise<number> {
  const r = (await c.call("fleet.show", { id: a.id })) as {
    brief: FleetBriefSummaryShape | null;
  };
  if (a.json) {
    sink.out(`${JSON.stringify(r)}\n`);
    return r.brief === null ? FLEET_EXIT_CODES.notFound : FLEET_EXIT_CODES.ok;
  }
  if (r.brief === null) {
    sink.err(`nimbus: no such brief, or it has expired: ${a.id}\n`);
    return FLEET_EXIT_CODES.notFound;
  }
  sink.out(`${r.brief.briefMarkdown ?? "(no markdown body)"}\n`);
  return FLEET_EXIT_CODES.ok;
}

export async function runDigest(
  c: FleetIpc,
  cmd: Extract<ParsedFleetArgs, { sub: "digest" }>,
  sink: OutcomeSink,
): Promise<number> {
  const r = (await c.call("fleet.digest", { windowMs: cmd.windowMs })) as FleetDigestResultShape;
  // `JSON.stringify(r)` with no indent, matching all four existing --json paths in this file.
  sink.out(cmd.json ? `${JSON.stringify(r)}\n` : `${r.markdown}\n`);
  // ok even when nothing was compared: a quiet night and a broken fleet must not look the same to
  // a script that checks the exit status.
  return FLEET_EXIT_CODES.ok;
}
