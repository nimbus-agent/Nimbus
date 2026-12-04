import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import { type CostFreshnessRow, costFreshnessLine } from "./cost-freshness-line.ts";

/**
 * `nimbus cost carbon [--since 7d|30d|90d] [--json]` (Phase 8 S5a-1): the local carbon series, in kgCO2e and kWh,
 * per provider and top service, from a carbon source's estimates (Cloud Carbon Footprint). Read from the local
 * index through `cost.carbon`; nothing is fetched. Carbon is never money and never part of a cost view. Every vendor
 * string is stripped of control and direction characters before it reaches the terminal.
 *
 * Exit codes: 0 when the series was read (estimates in the window or not), 1 when no carbon source is set up, for a
 * reply of an unexpected shape, and for a usage error.
 */
export interface CostCarbonIpc {
  call(method: string, params?: unknown): Promise<unknown>;
}
export interface CostCarbonSink {
  out(s: string): void;
  err(s: string): void;
}

export const CARBON_SINCE = ["7d", "30d", "90d"] as const;
type Since = (typeof CARBON_SINCE)[number];

export interface CostCarbonArgs {
  readonly json: boolean;
  readonly since?: Since;
}

/** One carbon source's own figures (Phase 8 S5a-2: sources are never summed). */
type CarbonBlock = {
  source: string;
  basis: "usage" | "spend" | "footprint";
  grain: "day" | "month";
  months: string[];
  note: string;
  totalKgCo2e: number;
  totalKwh: number | null;
  byProvider: { provider: string; kgCo2e: number; kwh: number | null }[];
  topServices: { provider: string; service: string; kgCo2e: number }[];
  days: number;
};

type CarbonReply = {
  range: { fromDay: string; toDay: string; label: string };
  status: "not_configured" | "no_data" | "ok";
  sources: CarbonBlock[];
  freshness: CostFreshnessRow[];
};

const DISPLAY_MAX = 120;
const clean = (s: string): string => {
  const t = stripTerminalText(s);
  return t.length > DISPLAY_MAX ? `${t.slice(0, DISPLAY_MAX)}...` : t;
};
const NUM = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const isSince = (v: string): v is Since => (CARBON_SINCE as readonly string[]).includes(v);

export function parseCostCarbonArgs(args: readonly string[]): CostCarbonArgs | undefined {
  let json = false;
  let since: Since | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? "";
    if (a === "--json") {
      json = true;
      continue;
    }
    let value: string | undefined;
    if (a === "--since") {
      value = args[i + 1];
      i += 1;
    } else if (a.startsWith("--since=")) {
      value = a.slice("--since=".length);
    } else {
      return undefined;
    }
    if (value === undefined || !isSince(value)) return undefined;
    since = value;
  }
  return since === undefined ? { json } : { json, since };
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNullableStr = (v: unknown): boolean => v === null || isStr(v);

const isNullableNum = (v: unknown): boolean => v === null || isNum(v);

function isProvider(v: unknown): boolean {
  return isObj(v) && isStr(v["provider"]) && isNum(v["kgCo2e"]) && isNullableNum(v["kwh"]);
}
function isService(v: unknown): boolean {
  return isObj(v) && isStr(v["provider"]) && isStr(v["service"]) && isNum(v["kgCo2e"]);
}
function isFreshness(v: unknown): boolean {
  return (
    isObj(v) &&
    isStr(v["source"]) &&
    isNullableStr(v["lastDay"]) &&
    isNullableStr(v["provisionalFrom"]) &&
    (v["gap"] === undefined || isStr(v["gap"]))
  );
}
function isRange(v: unknown): boolean {
  return isObj(v) && isStr(v["fromDay"]) && isStr(v["toDay"]) && isStr(v["label"]);
}
const allOf = (v: unknown, ok: (x: unknown) => boolean): boolean => Array.isArray(v) && v.every(ok);

function isBlock(v: unknown): boolean {
  return (
    isObj(v) &&
    isStr(v["source"]) &&
    (v["basis"] === "usage" || v["basis"] === "spend" || v["basis"] === "footprint") &&
    (v["grain"] === "day" || v["grain"] === "month") &&
    allOf(v["months"], isStr) &&
    isStr(v["note"]) &&
    isNum(v["totalKgCo2e"]) &&
    isNullableNum(v["totalKwh"]) &&
    isNum(v["days"]) &&
    allOf(v["byProvider"], isProvider) &&
    allOf(v["topServices"], isService)
  );
}

/** The whole reply `render` reads, nested entries included; anything else is the unexpected-reply error. */
function isReply(v: unknown): v is CarbonReply {
  if (!isObj(v)) return false;
  return (
    (v["status"] === "ok" || v["status"] === "no_data" || v["status"] === "not_configured") &&
    isRange(v["range"]) &&
    allOf(v["sources"], isBlock) &&
    allOf(v["freshness"], isFreshness)
  );
}

const kwhText = (kwh: number | null): string => (kwh === null ? "" : `, ${NUM.format(kwh)} kWh`);

/** Days with data for a daily source; the calendar months for a monthly one (never spread to days). */
const extentText = (b: CarbonBlock): string =>
  b.grain === "month"
    ? `monthly figures for ${b.months.map(clean).join(", ")}`
    : `${String(b.days)} days with data`;

function blockLines(b: CarbonBlock): string[] {
  return [
    `${clean(b.note)}`,
    `  ${NUM.format(b.totalKgCo2e)} kgCO2e${kwhText(b.totalKwh)}, ${extentText(b)}`,
    "  By provider:",
    ...b.byProvider.map(
      (p) => `    ${clean(p.provider)}  ${NUM.format(p.kgCo2e)} kgCO2e${kwhText(p.kwh)}`,
    ),
    "  Top services:",
    ...b.topServices.map(
      (s) => `    ${clean(s.provider)}/${clean(s.service)}  ${NUM.format(s.kgCo2e)} kgCO2e`,
    ),
  ];
}

function render(r: CarbonReply): string {
  const head = `Carbon, ${clean(r.range.label)} (${clean(r.range.fromDay)} to ${clean(r.range.toDay)})`;
  const freshness = r.freshness.map(costFreshnessLine).join("");
  if (r.status === "no_data") {
    return `${head}\nNo carbon estimates in the ${clean(r.range.label)}.\n${freshness}`;
  }
  const lines = [head, ...r.sources.flatMap(blockLines)];
  const apart =
    r.sources.length > 1
      ? "Each source is shown on its own; their figures are never added together.\n"
      : "";
  return `${lines.join("\n")}\n${freshness}${apart}Carbon figures are estimates, not money, and never part of a cost view.\n`;
}

export async function runCostCarbonWith(
  c: CostCarbonIpc,
  args: CostCarbonArgs,
  sink: CostCarbonSink,
): Promise<number> {
  let reply: unknown;
  try {
    reply = await c.call("cost.carbon", args.since === undefined ? {} : { since: args.since });
  } catch (e) {
    sink.err(`nimbus cost carbon: ${clean(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
  if (!isReply(reply)) {
    sink.err("nimbus cost carbon: the gateway sent an unexpected reply\n");
    return 1;
  }
  if (args.json) {
    sink.out(`${JSON.stringify(reply, null, 2)}\n`);
    return reply.status === "not_configured" ? 1 : 0;
  }
  if (reply.status === "not_configured") {
    sink.out(
      "No carbon source is set up. Use one or more of:\n" +
        "  nimbus connector auth cloud_carbon_footprint --api-base <url>   (your Cloud Carbon Footprint API)\n" +
        "  nimbus connector auth climatiq --token <api_key>               (estimates from your own spend)\n" +
        "  nimbus cost carbon import <dir>                               (your unzipped Watershed export)\n",
    );
    return 1;
  }
  sink.out(render(reply));
  return 0;
}
