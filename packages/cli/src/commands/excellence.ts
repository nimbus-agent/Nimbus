import { fetchAgentBrief } from "../lib/agent-cli-dispatcher.ts";
import { parseDurationToMs } from "../lib/parse-duration.ts";
import { scanBriefCommandFlags, writeBriefOutput } from "./_agent-brief-cli.ts";

/**
 * Local structural stand-in for the gateway's `ExcellenceBrief` (`agents/_lib/excellence-types.ts`);
 * the CLI cannot import gateway source (IPC-only rule). `--json` prints the object verbatim.
 */
export type ExcellenceBriefLike = { kind: "excellence"; services: unknown[]; gaps: unknown[] };

export function isExcellenceBriefLike(v: unknown): v is ExcellenceBriefLike {
  if (v === null || typeof v !== "object") return false;
  const b = v as Record<string, unknown>;
  return b["kind"] === "excellence" && Array.isArray(b["services"]) && Array.isArray(b["gaps"]);
}

const DAY_MS = 86_400_000;

const USAGE =
  "Usage: nimbus excellence [--service <id> | --team <owner>] [--since <duration>] " +
  "[--format markdown|slack|plain] [--json]\n" +
  "  --service    one declared service ([ci.service.<id>] / [metrics.dora.<id>])\n" +
  "  --team       the services an owner (@handle, e-mail or Backstage ref) owns\n" +
  "  --since      the window, in whole days, e.g. 30d (default: 30d; 1d..90d)\n" +
  "  --format     markdown (default) | slack | plain\n" +
  "  --json       print structured findings instead of the brief\n" +
  "The Security section (open critical/high findings per service) is filled only here, in the\n" +
  "local CLI; HTTP, MCP and ChatOps callers get the brief with that section withheld.";

export type ExcellenceCliArgs = {
  service: string | undefined;
  team: string | undefined;
  windowDays: number;
  format: "markdown" | "slack" | "plain";
  json: boolean;
};

export function parseExcellenceArgs(args: string[]): ExcellenceCliArgs {
  const { since, format, json, values } = scanBriefCommandFlags(args, {
    usage: USAGE,
    defaultSince: "30d",
    valueFlags: ["--service", "--team"],
  });
  if (values["--service"] !== undefined && values["--team"] !== undefined) {
    throw new Error(`--service and --team cannot be combined\n${USAGE}`);
  }
  const ms = parseDurationToMs(since);
  if (ms % DAY_MS !== 0 || ms < DAY_MS || ms > 90 * DAY_MS) {
    throw new Error(`--since must be a whole number of days, 1d..90d (got ${since})\n${USAGE}`);
  }
  return {
    service: values["--service"],
    team: values["--team"],
    windowDays: ms / DAY_MS,
    format,
    json,
  };
}

export type ExcellenceFetchParams = { windowDays: number; service?: string; team?: string };

/**
 * Declares the connection `cli` before `agents.excellence`: the gateway fills the Security section
 * only for a local owner caller, and an undeclared connection is `unknown` (the section withheld).
 */
export function fetchExcellenceBrief(params: ExcellenceFetchParams) {
  return fetchAgentBrief("excellence", params, isExcellenceBriefLike, { declareCli: true });
}

/** Testability seam (no `mock.module`). */
export type ExcellenceCommandDeps = { fetchBrief: typeof fetchExcellenceBrief };

const DEFAULT_EXCELLENCE_DEPS: ExcellenceCommandDeps = { fetchBrief: fetchExcellenceBrief };

export async function runExcellenceCommand(
  args: string[],
  deps: ExcellenceCommandDeps = DEFAULT_EXCELLENCE_DEPS,
): Promise<void> {
  const parsed = parseExcellenceArgs(args);
  const params: ExcellenceFetchParams = { windowDays: parsed.windowDays };
  if (parsed.service !== undefined) params.service = parsed.service;
  if (parsed.team !== undefined) params.team = parsed.team;
  const { brief, findings } = await deps.fetchBrief(params);
  writeBriefOutput(brief, findings, parsed);
}
