import { CliExit } from "../lib/cli-exit.ts";
import { runStatusCall } from "../lib/status-call.ts";
import { stripControlChars } from "../lib/strip-control-chars.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliPlatformPaths } from "../paths.ts";

export interface OncallNowArgs {
  readonly service?: string;
  readonly json: boolean;
}
export interface OncallNowIpc {
  call(method: string, params?: unknown): Promise<unknown>;
}
export interface OncallNowSink {
  out(s: string): void;
  err(s: string): void;
}

export const ONCALL_NOW_USAGE = "Usage: nimbus oncall now [--service <id|name>] [--json]";

type Shift = {
  source: string;
  userName: string;
  policyName: string | null;
  scheduleName: string | null;
  level: number | null;
  endMs: number | null;
  isMe: boolean;
};
type SourceAge = { source: string; oldestFetchedMs: number | null; stale: boolean };
type NowResult = {
  status: "ok" | "none_on_call" | "no_match" | "no_data";
  asOfMs: number;
  query: string | null;
  resolvedVia: string | null;
  sources: SourceAge[];
  shifts: Shift[];
  next: Shift[];
  known: string[];
  gaps: string[];
};

const SOURCE_LABEL: Record<string, string> = {
  pagerduty: "PagerDuty",
  jsm: "Jira Service Management",
};

/** A `--service` value: non-blank and not another flag. */
function serviceValue(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" || value.startsWith("-") ? undefined : value;
}

/** Reads `--service <v>` or `--service=<v>` at `i`; returns the value and the last index used. */
function takeServiceFlag(
  argv: readonly string[],
  i: number,
): { value: string; last: number } | undefined {
  const a = argv[i] as string;
  const last = a === "--service" ? i + 1 : i;
  const value = serviceValue(a === "--service" ? argv[last] : a.slice("--service=".length));
  return value === undefined ? undefined : { value, last };
}

export function parseOncallNowArgs(argv: readonly string[]): OncallNowArgs | undefined {
  let json = false;
  let service: string | undefined;
  let i = 0;
  while (i < argv.length) {
    const a = argv[i] as string;
    if (a === "--json") {
      json = true;
    } else if (a === "--service" || a.startsWith("--service=")) {
      if (service !== undefined) return undefined;
      const taken = takeServiceFlag(argv, i);
      if (taken === undefined) return undefined;
      service = taken.value;
      i = taken.last;
    } else {
      return undefined;
    }
    i += 1;
  }
  return { json, ...(service === undefined ? {} : { service }) };
}

const clean = (s: string): string => stripControlChars(s);

function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function shiftLine(s: Shift): string {
  const where = clean(s.scheduleName ?? s.policyName ?? "unknown schedule");
  const parts: string[] = [];
  if (s.policyName !== null) parts.push(clean(s.policyName));
  if (s.level !== null) parts.push(`level ${String(s.level)}`);
  if (s.endMs !== null) parts.push(`until ${utc(s.endMs)}`);
  const detail = parts.length === 0 ? "" : ` [${parts.join(", ")}]`;
  const label = SOURCE_LABEL[s.source] ?? clean(s.source);
  return `${where} -> ${clean(s.userName)}${detail} (${label})${s.isMe ? " <- you" : ""}\n`;
}

function ageLines(r: NowResult): string {
  let out = "";
  for (const src of r.sources) {
    const label = SOURCE_LABEL[src.source] ?? clean(src.source);
    if (src.oldestFetchedMs === null) {
      out += `${label} data age unknown\n`;
    } else {
      const minutes = Math.max(0, Math.round((r.asOfMs - src.oldestFetchedMs) / 60_000));
      out += `${label} data ${String(minutes)} min old\n`;
    }
    if (src.stale) out += "WARNING: older than 1 h; the shift may have changed\n";
  }
  return out;
}

function renderNoMatch(r: NowResult, target: string, sink: OncallNowSink): number {
  sink.err(`No on-call schedule, policy or service matches "${target}".\n`);
  if (r.known.length > 0) sink.err(`Known names: ${r.known.map(clean).join(", ")}\n`);
  for (const g of r.gaps) sink.err(`Note: ${clean(g)}\n`);
  sink.err(ageLines(r));
  return 1;
}

function renderOnCallNow(r: NowResult, sink: OncallNowSink): void {
  if (r.resolvedVia !== null) sink.out(`Matched by ${r.resolvedVia.replaceAll("_", " ")}.\n`);
  sink.out("On call now:\n");
  for (const s of r.shifts) sink.out(`  ${shiftLine(s)}`);
}

function renderResult(r: NowResult, sink: OncallNowSink): number {
  const target = r.query === null ? "any schedule" : clean(r.query);
  if (r.status === "no_data") {
    for (const g of r.gaps) sink.err(`${clean(g)}\n`);
    return 1;
  }
  if (r.status === "no_match") return renderNoMatch(r, target, sink);
  if (r.status === "none_on_call") sink.out(`No on-call shift covers now for ${target}.\n`);
  else renderOnCallNow(r, sink);
  if (r.next.length > 0) {
    sink.out("Next:\n");
    for (const s of r.next) sink.out(`  ${shiftLine(s)}`);
  }
  for (const g of r.gaps) sink.out(`Note: ${clean(g)}\n`);
  sink.out(ageLines(r));
  return 0;
}

export async function runOncallNowWith(
  c: OncallNowIpc,
  a: OncallNowArgs,
  sink: OncallNowSink,
): Promise<number> {
  return runStatusCall({
    json: a.json,
    sink,
    clean,
    okStatuses: ["ok", "none_on_call"],
    call: async () =>
      (await c.call(
        "oncall.now",
        a.service === undefined ? {} : { service: a.service },
      )) as NowResult,
    render: (r) => renderResult(r, sink),
  });
}

export async function runOncallNow(argv: string[]): Promise<void> {
  const a = parseOncallNowArgs(argv);
  if (a === undefined) {
    process.stderr.write(`${ONCALL_NOW_USAGE}\n`);
    throw new CliExit(1);
  }
  const code = await withGatewayIpc(
    (c) =>
      runOncallNowWith(c, a, {
        out: (s) => process.stdout.write(s),
        err: (s) => process.stderr.write(s),
      }),
    getCliPlatformPaths(),
  );
  if (code !== 0) throw new CliExit(code);
}
