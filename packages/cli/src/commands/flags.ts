// `nimbus flags list|show` (Phase 8 S2a): the indexed feature flags and the stale rule, read-only
// over the gateway's `flags.*` IPC. Every list ends with what the rule could not judge, so an empty
// stale list never reads as "nothing is stale" when some flags were not looked at.

import { CliExit } from "../lib/cli-exit.ts";
import { stripControlChars } from "../lib/strip-control-chars.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliPlatformPaths } from "../paths.ts";

export const FLAGS_USAGE =
  "Usage: nimbus flags list [--stale] [--service <id>] [--environment <env>] [--limit N] [--json]\n" +
  "       nimbus flags show <service:key | key> [--json]";

export type FlagsArgs =
  | {
      readonly kind: "list";
      readonly stale: boolean;
      readonly service?: string;
      readonly environment?: string;
      readonly limit?: number;
      readonly json: boolean;
    }
  | { readonly kind: "show"; readonly key: string; readonly json: boolean };

export interface FlagsIpc {
  call(method: string, params?: unknown): Promise<unknown>;
}
export interface FlagsSink {
  out(s: string): void;
  err(s: string): void;
}

type FlagView = {
  service: string;
  key: string;
  updatedAt: number | null;
  verdict: string;
  rules: string[];
};
type ListResult = {
  flags: FlagView[];
  matched?: number;
  report: {
    stale: number;
    fresh: number;
    unverifiable: number;
    cannotJudge: Record<string, number>;
    archived: number;
    notApplicable?: number;
  };
  staleAfterDays: number;
  note?: string;
};

const clean = (s: string): string => stripControlChars(s);

type ListFlags = { stale: boolean; service?: string; environment?: string; limit?: number };

/** Applies one `list` flag at `argv[i]`; returns the index of the last argv it consumed, or -1. */
function takeListFlag(argv: readonly string[], i: number, acc: ListFlags): number {
  const a = argv[i] as string;
  if (a === "--stale") {
    acc.stale = true;
    return i;
  }
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) return -1;
  if (a === "--service") acc.service = v;
  else if (a === "--environment") acc.environment = v;
  else if (a === "--limit") {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) return -1;
    acc.limit = n;
  } else return -1;
  return i + 1;
}

export function parseFlagsArgs(argv: readonly string[]): FlagsArgs | undefined {
  const [sub, ...rest] = argv;
  const json = rest.includes("--json");
  const args = rest.filter((a) => a !== "--json");
  if (sub === "show") {
    const [key, ...extra] = args;
    if (key === undefined || key.startsWith("--") || extra.length > 0) return undefined;
    return { kind: "show", key, json };
  }
  if (sub !== "list") return undefined;
  const acc: ListFlags = { stale: false };
  let at = 0;
  while (at < args.length) {
    const last = takeListFlag(args, at, acc);
    if (last < 0) return undefined;
    at = last + 1;
  }
  return { kind: "list", ...acc, json };
}

function isoDay(ms: number | null): string {
  return ms === null ? "unknown" : new Date(ms).toISOString().slice(0, 10);
}

function reportLine(r: ListResult): string {
  const cannot = Object.entries(r.report.cannotJudge);
  const cannotTotal = cannot.reduce((a, [, n]) => a + n, 0);
  const parts = cannot.map(([s, n]) => `${s} ${String(n)}`).join(", ");
  const detail = cannot.length === 0 ? "" : ` (${parts})`;
  return (
    `${String(r.report.stale)} stale · ${String(r.report.fresh)} fresh · ` +
    `${String(cannotTotal)} not judged${detail} · ${String(r.report.unverifiable)} no change time` +
    ` (stale after ${String(r.staleAfterDays)} days unchanged)\n`
  );
}

function renderList(r: ListResult, sink: FlagsSink): void {
  if (r.note !== undefined) {
    sink.out(`${clean(r.note)}\n`);
    return;
  }
  const rep = r.report;
  const indexed =
    rep.stale +
    rep.fresh +
    rep.unverifiable +
    rep.archived +
    (rep.notApplicable ?? 0) +
    Object.values(rep.cannotJudge).reduce((a, b) => a + b, 0);
  if (indexed === 0) {
    sink.out(
      "No feature flags are indexed (connect launchdarkly, flagsmith, split, unleash or statsig, then sync).\n",
    );
    return;
  }
  if (r.flags.length > 0) {
    sink.out("KEY\tVERDICT\tLAST CHANGE\n");
    for (const f of r.flags) {
      const verdict = f.rules.length > 0 ? `${f.verdict}: ${f.rules.join(", ")}` : f.verdict;
      const label = clean(`${f.service}:${f.key}`);
      sink.out(`${label}\t${verdict}\t${isoDay(f.updatedAt)}\n`);
    }
    if (r.matched !== undefined && r.matched > r.flags.length) {
      sink.out(`showing ${String(r.flags.length)} of ${String(r.matched)}; use --limit for more\n`);
    }
  } else {
    sink.out("No flags match.\n");
  }
  sink.out(reportLine(r));
}

function listParams(a: Extract<FlagsArgs, { kind: "list" }>): Record<string, unknown> {
  return {
    ...(a.stale ? { stale: true } : {}),
    ...(a.service === undefined ? {} : { service: a.service }),
    ...(a.environment === undefined ? {} : { environment: a.environment }),
    ...(a.limit === undefined ? {} : { limit: a.limit }),
  };
}

export async function runFlagsWith(c: FlagsIpc, a: FlagsArgs, sink: FlagsSink): Promise<number> {
  try {
    if (a.kind === "list") {
      const r = (await c.call("flags.list", listParams(a))) as ListResult;
      if (a.json) sink.out(`${JSON.stringify(r)}\n`);
      else renderList(r, sink);
      return 0;
    }
    const r = (await c.call("flags.show", { key: a.key })) as { flag: unknown };
    if (r.flag === null) {
      sink.err(`nimbus flags show: no indexed flag "${clean(a.key)}"\n`);
      return 1;
    }
    sink.out(`${JSON.stringify(a.json ? r : r.flag, null, a.json ? undefined : 2)}\n`);
    return 0;
  } catch (e) {
    sink.err(`nimbus flags: ${clean(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
}

export async function runFlagsCommand(argv: string[]): Promise<void> {
  const a = parseFlagsArgs(argv);
  if (a === undefined) {
    process.stderr.write(`${FLAGS_USAGE}\n`);
    throw new CliExit(1);
  }
  const code = await withGatewayIpc(
    (c) =>
      runFlagsWith(c, a, {
        out: (s) => process.stdout.write(s),
        err: (s) => process.stderr.write(s),
      }),
    getCliPlatformPaths(),
  );
  if (code !== 0) throw new CliExit(code);
}
