import type { BriefTextFormat } from "../format/slack-markdown.ts";
import { fetchAgentBrief } from "../lib/agent-cli-dispatcher.ts";
import { parseDurationToMs } from "../lib/parse-duration.ts";
import { scanBriefCommandFlags, writeBriefOutput } from "./_agent-brief-cli.ts";
import { ONCALL_HANDOFF_USAGE, runOncallHandoff } from "./oncall-handoff.ts";
import { ONCALL_NOW_USAGE, runOncallNow } from "./oncall-now.ts";
import { ONCALL_PUSHED_USAGE, runOncallPushed } from "./oncall-pushed.ts";

/**
 * Local structural stand-in for the gateway's `OncallBrief` (`agents/_lib/oncall-types.ts`).
 * The CLI cannot import gateway source (IPC-only rule) — the same situation `standup.ts`'s
 * `StandupBriefLike` and `changelog.ts`'s `ChangelogBriefLike` document. Only the fields needed
 * to confirm the shape are checked; `--json` prints the object verbatim, whatever extra fields
 * it carries.
 *
 * `incident` is checked as a non-null object rather than by its own fields: it is the one part of
 * this brief that is never absent — the gateway REFUSES rather than emitting a brief without one
 * — so its presence is what distinguishes an oncall brief from anything else on the wire.
 */
export type OncallBriefLike = {
  kind: "oncall";
  incident: Record<string, unknown>;
  messages: unknown[];
  priorIncidents: unknown[];
  gaps: unknown[];
};

export function isOncallBriefLike(v: unknown): v is OncallBriefLike {
  if (v === null || typeof v !== "object") return false;
  const b = v as Record<string, unknown>;
  const incident = b["incident"];
  return (
    b["kind"] === "oncall" &&
    incident !== null &&
    typeof incident === "object" &&
    !Array.isArray(incident) &&
    Array.isArray(b["messages"]) &&
    Array.isArray(b["priorIncidents"]) &&
    Array.isArray(b["gaps"])
  );
}

export type OncallFormat = BriefTextFormat;

export type OncallCliArgs = {
  sinceMs: number;
  incidentId?: string;
  service?: string;
  format: OncallFormat;
  json: boolean;
};

const DEFAULT_SINCE = "24h";

/**
 * The window bound `agents.oncall` enforces, mirrored here so a typo fails on the command line.
 *
 * Rejected LOCALLY as well as in the gateway, for the same reason `--incident`/`--service`
 * exclusivity is: the gateway's check is the real one — it guards every transport — but this
 * command's own usage text declares a 90-day maximum, and forwarding `--since 91d` anyway would
 * make the usage text a lie and cost the user a round trip to learn it. `nimbus standup` takes the
 * other option and says "the gateway refuses a longer window" in its usage text instead; both are
 * honest, but this command already validates one flag pair locally, so validating here keeps a
 * single rule rather than two.
 */
const MAX_SINCE_MS = 90 * 24 * 60 * 60 * 1000;

const USAGE =
  "Usage: nimbus oncall [--incident <item-id>] [--service <name>] [--since <duration>]\n" +
  "                     [--format markdown|slack|plain] [--json]\n" +
  "  --incident   brief this incident by its index item id (ids: nimbus query --type incident)\n" +
  "  --service    pick the newest active incident on this configured service instead\n" +
  "  --since      CHAT lookback only, e.g. 24h, 3d (default: 24h; max 90d). The deployment,\n" +
  "               change and prior-incident lanes anchor on when the incident opened and are\n" +
  "               not affected by this\n" +
  "  --format     markdown (default) | slack | plain — a text transform over the\n" +
  "               brief's Markdown, never a re-render from findings\n" +
  "  --json       print structured findings instead of the brief\n" +
  "\n" +
  "With neither --incident nor --service, briefs the newest active incident assigned to YOU,\n" +
  "resolved from `[user] me_person_id` in nimbus.toml, else `git config user.email`,\n" +
  "else the account GitHub is connected with; it never guesses from your OS username. Refuses rather than printing an empty brief when nothing is assigned —\n" +
  "an empty on-call brief reads as `you are clear`, which is the one wrong answer that looks right.\n" +
  "\n" +
  ONCALL_NOW_USAGE +
  "\n" +
  ONCALL_HANDOFF_USAGE +
  "\n" +
  ONCALL_PUSHED_USAGE;

export function parseOncallArgs(args: string[]): OncallCliArgs {
  const { since, format, json, values } = scanBriefCommandFlags(args, {
    usage: USAGE,
    defaultSince: DEFAULT_SINCE,
    valueFlags: ["--incident", "--service"],
  });
  const incidentId = values["--incident"];
  const service = values["--service"];

  // Rejected HERE as well as in the gateway, deliberately. The gateway's check is the real one —
  // it guards every transport — but a CLI that forwarded a contradictory pair would make the user
  // wait for a round trip to learn about a typo they can see on their own command line.
  if (incidentId !== undefined && service !== undefined) {
    throw new Error(
      `--incident and --service are mutually exclusive — an explicit incident already ` +
        `determines its service\n${USAGE}`,
    );
  }

  const sinceMs = parseDurationToMs(since);
  if (sinceMs > MAX_SINCE_MS) {
    throw new Error(`--since must not exceed 90d (got: ${since})\n${USAGE}`);
  }

  return {
    sinceMs,
    ...(incidentId === undefined ? {} : { incidentId }),
    ...(service === undefined ? {} : { service }),
    format,
    json,
  };
}

export type OncallFetchParams = { sinceMs: number; incidentId?: string; service?: string };
export type OncallFetchResult = { brief: string; findings: OncallBriefLike };

/**
 * The real `agents.oncall` round trip — `lib/agent-cli-dispatcher.ts`'s `fetchAgentBrief` (exit 1
 * if no gateway is running, exit 2 on any later failure, a failed connect included), returning the
 * raw `{ brief, findings }` for `runOncallCommand` below to print.
 *
 * All three gateway refusals (`ERR_ONCALL_NO_ACTIVE_INCIDENT`,
 * `ERR_ONCALL_INCIDENT_NOT_FOUND`, `ERR_ONCALL_IDENTITY_UNRESOLVED`) arrive as JSON-RPC errors
 * whose messages name their own remediation, printed verbatim to stderr. None is an empty brief:
 * every section anchors on a selected incident, so a brief without one would be six headings over
 * nothing — which during an incident reads as "nothing is wrong".
 */
export function fetchOncallBrief(params: OncallFetchParams): Promise<OncallFetchResult> {
  return fetchAgentBrief("oncall", params, isOncallBriefLike);
}

/** Testability seam mirroring `StandupCommandDeps`/`ChangelogCommandDeps` — no `mock.module`. */
export type OncallCommandDeps = {
  fetchBrief: typeof fetchOncallBrief;
};

const defaultOncallDeps: OncallCommandDeps = { fetchBrief: fetchOncallBrief };

/**
 * `nimbus oncall` never emits ANSI: `markdown`/`slack`/`plain` are all colorless text transforms
 * over the brief's own Markdown, and `--json` is JSON. There is nothing for NO_COLOR to strip.
 */
export async function runOncallCommand(
  args: string[],
  deps: OncallCommandDeps = defaultOncallDeps,
): Promise<void> {
  if (args[0] === "now") {
    await runOncallNow(args.slice(1));
    return;
  }
  if (args[0] === "handoff") {
    await runOncallHandoff(args.slice(1));
    return;
  }
  if (args[0] === "pushed") {
    await runOncallPushed(args.slice(1));
    return;
  }
  const parsed = parseOncallArgs(args);

  const { brief, findings } = await deps.fetchBrief({
    sinceMs: parsed.sinceMs,
    ...(parsed.incidentId === undefined ? {} : { incidentId: parsed.incidentId }),
    ...(parsed.service === undefined ? {} : { service: parsed.service }),
  });
  writeBriefOutput(brief, findings, parsed);
}
