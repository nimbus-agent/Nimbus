import { resolve } from "node:path";

import { stripTerminalText } from "../lib/strip-terminal-text.ts";

/**
 * `nimbus cost carbon import <dir> [--basis location|market] [--dry-run] [--json]` and
 * `nimbus cost carbon import --remove <importId> [--json]` (Phase 8 S5a-3): the owner's unzipped Watershed footprint
 * export, imported as monthly carbon figures through `cost.carbonImport` (served only to the owner's terminal). The
 * directory is resolved against the current directory here; nothing is fetched and nothing leaves the machine.
 *
 * Exit codes: 0 when the import ran (imported, unchanged or a dry run) or the removal did; 1 for a refusal, an
 * unexpected reply and a usage error.
 */
export interface CostCarbonImportIpc {
  call(method: string, params?: unknown): Promise<unknown>;
}
export interface CostCarbonImportSink {
  out(s: string): void;
  err(s: string): void;
}

export type CostCarbonImportArgs =
  | {
      readonly kind: "import";
      readonly path: string;
      readonly basis: "location" | "market";
      readonly dryRun: boolean;
      readonly json: boolean;
    }
  | { readonly kind: "remove"; readonly importId: string; readonly json: boolean };

type Report = {
  importId: string;
  status: "imported" | "unchanged" | "dry_run";
  basis: "location" | "market";
  months: string[];
  lines: number;
  counts: { cloud: number; nonCloud: number; unjoined: number; unmapped: number };
};

const clean = (s: string): string => stripTerminalText(s).slice(0, 200);

type Flags = { path?: string; basis?: string; remove?: string; dryRun: boolean; json: boolean };

/** The flags, or undefined for an unknown flag, a flag without its value or a second path. */
function scan(args: readonly string[]): Flags | undefined {
  const f: Flags = { dryRun: false, json: false };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? "";
    if (a === "--dry-run") f.dryRun = true;
    else if (a === "--json") f.json = true;
    else if (a === "--basis" || a === "--remove") {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("-")) return undefined;
      if (a === "--basis") f.basis = v;
      else f.remove = v;
      i += 1;
    } else if (a.startsWith("-") || f.path !== undefined) return undefined;
    else f.path = a;
  }
  return f;
}

export function parseCostCarbonImportArgs(
  args: readonly string[],
  cwd: string = process.cwd(),
): CostCarbonImportArgs | undefined {
  const f = scan(args);
  if (f === undefined) return undefined;
  if (f.remove !== undefined) {
    if (f.path !== undefined || f.basis !== undefined || f.dryRun) return undefined;
    return { kind: "remove", importId: f.remove, json: f.json };
  }
  const basis = f.basis ?? "location";
  if (f.path === undefined || (basis !== "location" && basis !== "market")) return undefined;
  return { kind: "import", path: resolve(cwd, f.path), basis, dryRun: f.dryRun, json: f.json };
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function isReport(v: unknown): v is Report {
  if (v === null || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  const c = r["counts"] as Record<string, unknown> | null | undefined;
  return (
    typeof r["importId"] === "string" &&
    (r["status"] === "imported" || r["status"] === "unchanged" || r["status"] === "dry_run") &&
    (r["basis"] === "location" || r["basis"] === "market") &&
    Array.isArray(r["months"]) &&
    (r["months"] as unknown[]).every((m) => typeof m === "string") &&
    isNum(r["lines"]) &&
    c !== null &&
    typeof c === "object" &&
    isNum(c["cloud"]) &&
    isNum(c["nonCloud"]) &&
    isNum(c["unjoined"]) &&
    isNum(c["unmapped"])
  );
}

function render(r: Report): string {
  const months = r.months.map(clean).join(", ") || "no month";
  const lines = [
    `Watershed import ${clean(r.importId)}: ${String(r.lines)} carbon lines for ${months} (${clean(r.basis)}-based)`,
    `  ${String(r.counts.cloud)} cloud rows`,
  ];
  if (r.counts.nonCloud > 0)
    lines.push(`  ${String(r.counts.nonCloud)} non-cloud rows not imported`);
  if (r.counts.unjoined > 0) {
    lines.push(
      `  ${String(r.counts.unjoined)} rows did not join a cloud activity row (not imported)`,
    );
  }
  if (r.counts.unmapped > 0) {
    lines.push(
      `  ${String(r.counts.unmapped)} rows had a provider other than aws, azure or gcp (not imported)`,
    );
  }
  if (r.status === "unchanged") lines.push("This export is already imported; nothing was written.");
  if (r.status === "dry_run") lines.push("Dry run: nothing was written.");
  return `${lines.join("\n")}\n`;
}

export async function runCostCarbonImportWith(
  c: CostCarbonImportIpc,
  args: CostCarbonImportArgs,
  sink: CostCarbonImportSink,
): Promise<number> {
  const params =
    args.kind === "remove"
      ? { remove: args.importId }
      : { path: args.path, basis: args.basis, dryRun: args.dryRun };
  let reply: unknown;
  try {
    reply = await c.call("cost.carbonImport", params);
  } catch (e) {
    sink.err(`nimbus cost carbon import: ${clean(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
  // The reply is checked before any output, `--json` included.
  const text = textOf(args, reply);
  if (text === undefined) {
    sink.err("nimbus cost carbon import: the gateway sent an unexpected reply\n");
    return 1;
  }
  sink.out(args.json ? `${JSON.stringify(reply, null, 2)}\n` : text);
  return 0;
}

/** The text a valid reply renders to, or `undefined` when the reply is not the shape `args` asked for. */
function textOf(args: CostCarbonImportArgs, reply: unknown): string | undefined {
  if (args.kind === "remove") {
    const removed = (reply as { removed?: unknown } | null)?.removed;
    return isNum(removed)
      ? `Removed ${String(removed)} carbon lines of ${clean(args.importId)}.\n`
      : undefined;
  }
  return isReport(reply) ? render(reply) : undefined;
}
