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

type CarbonReply = {
  range: { fromDay: string; toDay: string; label: string };
  status: "not_configured" | "no_data" | "ok";
  totalKgCo2e: number;
  totalKwh: number;
  byProvider: { provider: string; kgCo2e: number; kwh: number }[];
  topServices: { provider: string; service: string; kgCo2e: number }[];
  days: number;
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

function isReply(v: unknown): v is CarbonReply {
  if (v === null || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return (
    (r["status"] === "ok" || r["status"] === "no_data" || r["status"] === "not_configured") &&
    typeof r["totalKgCo2e"] === "number" &&
    typeof r["totalKwh"] === "number" &&
    Array.isArray(r["byProvider"]) &&
    Array.isArray(r["topServices"]) &&
    Array.isArray(r["freshness"]) &&
    typeof r["range"] === "object" &&
    r["range"] !== null
  );
}

function render(r: CarbonReply): string {
  const head = `Carbon, ${clean(r.range.label)} (${clean(r.range.fromDay)} to ${clean(r.range.toDay)})`;
  const freshness = r.freshness.map(costFreshnessLine).join("");
  if (r.status === "no_data") {
    return `${head}\nNo carbon estimates in the ${clean(r.range.label)}.\n${freshness}`;
  }
  const lines = [
    `${head}: ${NUM.format(r.totalKgCo2e)} kgCO2e, ${NUM.format(r.totalKwh)} kWh, ${String(r.days)} days with data`,
    "By provider:",
    ...r.byProvider.map(
      (p) => `  ${clean(p.provider)}  ${NUM.format(p.kgCo2e)} kgCO2e  ${NUM.format(p.kwh)} kWh`,
    ),
    "Top services:",
    ...r.topServices.map(
      (s) => `  ${clean(s.provider)}/${clean(s.service)}  ${NUM.format(s.kgCo2e)} kgCO2e`,
    ),
  ];
  return `${lines.join("\n")}\n${freshness}Carbon figures are estimates, not money, and never part of a cost view.\n`;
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
      "No carbon source is set up. Point Nimbus at your Cloud Carbon Footprint API: nimbus connector auth cloud_carbon_footprint --api-base <url>\n",
    );
    return 1;
  }
  sink.out(render(reply));
  return 0;
}
