import { fetchAgentBrief } from "../lib/agent-cli-dispatcher.ts";
import { writeBriefOutput } from "./_agent-brief-cli.ts";

/**
 * Local structural stand-in for the gateway's `SecurityBrief` (`agents/_lib/security-types.ts`);
 * the CLI cannot import gateway source (IPC-only rule). `--json` prints the object verbatim.
 */
export type SecurityBriefLike = { kind: "security"; top: unknown[]; gaps: unknown[] };

export function isSecurityBriefLike(v: unknown): v is SecurityBriefLike {
  if (v === null || typeof v !== "object") return false;
  const b = v as Record<string, unknown>;
  return b["kind"] === "security" && Array.isArray(b["top"]) && Array.isArray(b["gaps"]);
}

export const SECURITY_BRIEF_USAGE = [
  "Usage: nimbus security [<target>] [--service <id> | --repo <repo> | --team <owner>]",
  "                       [--severity <level>] [--limit <n>] [--include-suppressed] [--json]",
  "  <target>             a service id, else a repository (github:owner/name or owner/name)",
  "  --service <id>       a declared service id (scan --service takes a connector id instead)",
  "  --repo <repo>        a repository; reaches a repo named scan, help, triage or respond",
  "  --team <owner>       the repositories of the services an owner owns",
  "  --severity <level>   critical | high | medium | low | info (default: info)",
  "  --limit <n>          findings per section, 1..100 (default: 20)",
  "  --include-suppressed also rank suppressed findings",
  "  --json               print structured findings instead of the brief",
  "  Subcommands: scan (local secrets scan), triage (one finding, after your approval),",
  "    respond (an Okta account or a FireHydrant incident, after your approval), help",
].join("\n");

export type SecurityBriefArgs = {
  target?: string;
  service?: string;
  repo?: string;
  team?: string;
  minSeverity?: string;
  limit?: number;
  includeSuppressed: boolean;
  json: boolean;
};

const SEVERITIES = ["critical", "high", "medium", "low", "info"];
const MAX_LIMIT = 100;

function flagValue(args: readonly string[], i: number): string {
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) {
    throw new Error(`${String(args[i])} needs a value\n${SECURITY_BRIEF_USAGE}`);
  }
  return v;
}

function parseLimit(raw: string): number {
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < 1 || n > MAX_LIMIT) {
    throw new Error(`--limit must be an integer 1..${String(MAX_LIMIT)} (got ${raw})`);
  }
  return n;
}

type ValueFlagSetter = (out: SecurityBriefArgs, value: string) => void;

function parseSeverity(raw: string): string {
  if (!SEVERITIES.includes(raw)) {
    throw new Error(`--severity must be one of ${SEVERITIES.join(", ")} (got ${raw})`);
  }
  return raw;
}

/** One setter per value flag; the table is also the set of flags that take a value. */
const VALUE_FLAG_SETTERS: Readonly<Record<string, ValueFlagSetter>> = {
  "--service": (out, v) => {
    out.service = v;
  },
  "--repo": (out, v) => {
    out.repo = v;
  },
  "--team": (out, v) => {
    out.team = v;
  },
  "--limit": (out, v) => {
    out.limit = parseLimit(v);
  },
  "--severity": (out, v) => {
    out.minSeverity = parseSeverity(v);
  },
};

function applyPositional(out: SecurityBriefArgs, a: string): void {
  if (a.startsWith("-")) throw new Error(`Unknown flag: ${a}\n${SECURITY_BRIEF_USAGE}`);
  if (out.target !== undefined) {
    throw new Error(`Unexpected argument: ${a}\n${SECURITY_BRIEF_USAGE}`);
  }
  out.target = a;
}

/** Applies the argument at `i` to `out`; returns how many arguments it consumed. */
function applyArg(out: SecurityBriefArgs, args: readonly string[], i: number): number {
  const a = args[i] ?? "";
  if (a === "--json") out.json = true;
  else if (a === "--include-suppressed") out.includeSuppressed = true;
  else if (a === "--help" || a === "-h") throw new Error(SECURITY_BRIEF_USAGE);
  else if (Object.hasOwn(VALUE_FLAG_SETTERS, a)) {
    VALUE_FLAG_SETTERS[a]?.(out, flagValue(args, i));
    return 2;
  } else applyPositional(out, a);
  return 1;
}

/** Strict: an unknown flag or a second positional is refused with the usage text. */
export function parseSecurityBriefArgs(args: readonly string[]): SecurityBriefArgs {
  const out: SecurityBriefArgs = { includeSuppressed: false, json: false };
  for (let i = 0; i < args.length; ) i += applyArg(out, args, i);
  return out;
}

export function securityBriefParams(a: SecurityBriefArgs): Record<string, unknown> {
  const p: Record<string, unknown> = {};
  if (a.target !== undefined) p["target"] = a.target;
  if (a.service !== undefined) p["service"] = a.service;
  if (a.repo !== undefined) p["repo"] = a.repo;
  if (a.team !== undefined) p["team"] = a.team;
  if (a.minSeverity !== undefined) p["minSeverity"] = a.minSeverity;
  if (a.limit !== undefined) p["limit"] = a.limit;
  if (a.includeSuppressed) p["includeSuppressed"] = true;
  return p;
}

export function fetchSecurityBrief(params: Record<string, unknown>) {
  // `agents.security` serves only a `cli`/`ui` connection, so the brief connection declares itself first.
  return fetchAgentBrief("security", params, isSecurityBriefLike, { declareCli: true });
}

/** Testability seam (no `mock.module`). */
export type SecurityBriefDeps = { fetchBrief: typeof fetchSecurityBrief };

const DEFAULT_SECURITY_BRIEF_DEPS: SecurityBriefDeps = { fetchBrief: fetchSecurityBrief };

export async function runSecurityBrief(
  parsed: SecurityBriefArgs,
  deps: SecurityBriefDeps = DEFAULT_SECURITY_BRIEF_DEPS,
): Promise<void> {
  const { brief, findings } = await deps.fetchBrief(securityBriefParams(parsed));
  writeBriefOutput(brief, findings, { json: parsed.json, format: "markdown" });
}
