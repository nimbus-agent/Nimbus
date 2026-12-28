/** One use report of IAM: asked for, waited for, and read to its last page or not at all. */
import { field, type Json } from "../supplychain/json-read.ts";
import { isRecord } from "../util/json-object.ts";
import { type AwsIam, AwsReadError } from "./aws-iam.ts";
import type { UseRow } from "./types.ts";

const POLL_MS = 2_000;
const POLL_FOR_MS = 60_000;
const MAX_PAGES = 50;

const failed = (gap: string): AwsReadError => new AwsReadError("failed", gap);
const unreadable = (): AwsReadError => failed("the use report could not be read");

function name(from: Json, key: string): string {
  const v = from[key];
  if (typeof v !== "string" || v === "") throw unreadable();
  return v.toLowerCase();
}

/** Absent means never, in the time AWS keeps. Anything that is not a date is an error, never "never". */
function time(from: Json, key: string): number | null {
  const v = from[key];
  if (v === undefined || v === null) return null;
  const at = typeof v === "string" ? Date.parse(v) : Number.NaN;
  if (Number.isNaN(at)) throw unreadable();
  return at;
}

function objectsOf(from: Json, key: string): readonly Json[] {
  const v = from[key] ?? [];
  if (!Array.isArray(v) || !v.every(isRecord)) throw unreadable();
  return v;
}

function rowsOf(service: Json): UseRow[] {
  const namespace = name(service, "ServiceNamespace");
  return [
    { service: namespace, action: "", lastUsedAt: time(service, "LastAuthenticated") },
    ...objectsOf(service, "TrackedActionsLastAccessed").map((a) => ({
      service: namespace,
      action: name(a, "ActionName"),
      lastUsedAt: time(a, "LastAccessedTime"),
    })),
  ];
}

export interface ReportDeps {
  readonly aws: AwsIam;
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
}

export async function readUseReport(
  { aws, now, wait }: ReportDeps,
  arn: string,
): Promise<{ readonly startedAt: number; readonly rows: readonly UseRow[] }> {
  const startedAt = now();
  const job = await aws.startReport(arn);
  const finished = async (): Promise<Awaited<ReturnType<AwsIam["reportPage"]>>> => {
    const page = await aws.reportPage(job, null);
    const status = field(page.body, "JobStatus");
    if (status === "COMPLETED") return page;
    if (status !== "IN_PROGRESS") throw failed("AWS could not make the use report");
    if (now() - startedAt >= POLL_FOR_MS) throw failed("AWS took too long over the use report");
    await wait(POLL_MS);
    return finished();
  };
  const rows = new Map<string, UseRow>();
  const collect = async (page: Awaited<ReturnType<typeof finished>>, count: number) => {
    if (field(page.body, "JobStatus") !== "COMPLETED") throw unreadable();
    for (const row of objectsOf(page.body, "ServicesLastAccessed").flatMap(rowsOf)) {
      // One service on two pages is one service, and its latest use counts.
      const key = `${row.service}:${row.action}`;
      const known = rows.get(key)?.lastUsedAt ?? null;
      const later = known === null || (row.lastUsedAt ?? 0) > known;
      rows.set(key, later ? row : { ...row, lastUsedAt: known });
    }
    if (page.next === null) return;
    if (count >= MAX_PAGES) throw failed("the use report is longer than this release reads");
    await collect(await aws.reportPage(job, page.next), count + 1);
  };
  await collect(await finished(), 1);
  return { startedAt, rows: [...rows.values()] };
}
