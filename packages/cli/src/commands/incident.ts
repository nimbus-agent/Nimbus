import type { IPCClient } from "../ipc-client/index.ts";
import { CliExit } from "../lib/cli-exit.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { BATCH_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliBasePaths } from "../paths.ts";
import { runCausesCommand } from "./incident-causes.ts";
import { type DebtReplyLike, formatDebt } from "./incident-debt-format.ts";
import { type FindingsReplyLike, formatFindings } from "./incident-findings-format.ts";
import {
  type CascadeGroupLike,
  formatCascadeGroups,
  formatTimeline,
  INCIDENT_USAGE,
  type IncidentArgs,
  listLine,
  parseIncidentArgs,
  recordFooter,
  type SourceLike,
  type SummaryLike,
  sourcesLine,
  type TimelineReplyLike,
} from "./incident-format.ts";
import { runPostmortemCommand } from "./incident-postmortem.ts";
import { runRemediation } from "./incident-remediate.ts";
import { runRunbookCommand } from "./incident-runbook.ts";
import { runIncidentSecurityCommand } from "./incident-security.ts";
import { runUpdateCommand } from "./incident-update.ts";

/**
 * `nimbus incident list | show <id> | timeline <id> | investigate <id> [--live]` (Phase 10 IC3, IC4, IC9a): the incident records the gateway assembled from the local
 * index, with no model and nothing leaving the machine. The three `incident.*` methods answer only a connection
 * that DECLARED `cli` or `ui`, so every subcommand declares `cli` before its first call. The Markdown may carry
 * text from the index (a title, a chat message), so every line is stripped of control characters before it
 * reaches the terminal.
 */
export type IncidentIpc = Pick<IPCClient, "call">;
export interface IncidentSink {
  out(s: string): void;
  err(s: string): void;
}

/** Strips control characters line by line, keeping the line structure the Markdown needs. */
export function cleanMarkdown(markdown: string): string {
  return markdown
    .split(/\r?\n/)
    .map((line) => stripTerminalText(line))
    .join("\n");
}

type ListReply = {
  status: "ok" | "none" | "no_data";
  records: SummaryLike[];
  sources: SourceLike[];
  groups?: CascadeGroupLike[] | null;
};

type GetReply = {
  record: {
    summary: SummaryLike;
    markdown: string;
    versions: unknown[];
    /** IC4: where this record stands in the live cascade (a rendered block), absent on an older gateway. */
    cascade?: { status: "ok"; markdown: string } | { status: "unavailable" } | null;
    /** The deployments that may matter and what happened to them since; absent on an older gateway. */
    candidates?: { status: "ok"; markdown: string } | { status: "unavailable" } | null;
    /** What belongs to a security threat, as a rendered block; only such a record has it. */
    related?: { markdown: string } | null;
    /** Open findings in the service's repositories now; absent on an older gateway, `null` when it does not apply. */
    openRisk?: { status: "ok"; critical: number; high: number } | { status: "unavailable" } | null;
  } | null;
  reason?: "no_item" | "not_assembled";
  triggerItemId?: string;
  /** The alert that was asked for, when it joined the record in this reply. */
  joinedFrom?: string;
};

type InvestigateReply = { investigation: unknown; markdown: string; joinedFrom?: string };

type AssembleReply = { outcome: string; record: SummaryLike };

const NO_DATA_HINT =
  "No incident source is connected. Connect PagerDuty, Jira Service Management, Sentry, Monte Carlo, Bigeye, Prometheus, Grafana, Datadog or CloudWatch (nimbus connector auth <service>).\n";

async function listRecords(
  c: IncidentIpc,
  a: Extract<IncidentArgs, { verb: "list" }>,
  sink: IncidentSink,
): Promise<number> {
  await declareCliClientKind(c);
  const r = await c.call<ListReply>("incident.list", {
    ...(a.open ? { open: true } : {}),
    ...(a.service === undefined ? {} : { service: a.service }),
    ...(a.source === undefined ? {} : { source: a.source }),
    ...(a.limit === undefined ? {} : { limit: a.limit }),
    ...(a.cascade ? { cascade: true } : {}),
  });
  if (a.json) {
    sink.out(`${JSON.stringify(r)}\n`);
    return r.status === "no_data" ? 1 : 0;
  }
  if (r.status === "no_data") {
    sink.err(NO_DATA_HINT);
    return 1;
  }
  if (r.status === "none") {
    sink.out(`No incident records match. ${sourcesLine(r.sources)}\n`);
    return 0;
  }
  for (const rec of r.records) sink.out(`${listLine(rec)}\n`);
  if (a.cascade) {
    sink.out("\n");
    for (const line of formatCascadeGroups(r.groups ?? null)) sink.out(`${line}\n`);
  }
  return 0;
}

async function showTimeline(
  c: IncidentIpc,
  a: Extract<IncidentArgs, { verb: "timeline" }>,
  sink: IncidentSink,
): Promise<number> {
  await declareCliClientKind(c);
  const t = await c.call<TimelineReplyLike>("incident.timeline", {
    id: a.id,
    ...(a.version === undefined ? {} : { version: a.version }),
  });
  if (a.json) sink.out(`${JSON.stringify(t)}\n`);
  else sink.out(`${formatTimeline(t)}\n`);
  return 0;
}

/** The record shown is the one that this alert joined; `where` names it. */
function joinedNote(alertId: string, where: string): string {
  const command = `nimbus incident show ${stripTerminalText(alertId)} --own`;
  return `This alert joined ${where}. Give it its own with: ${command}\n\n`;
}

function investigationJoinedNote(r: { readonly joinedFrom?: string }): string {
  return r.joinedFrom === undefined
    ? ""
    : joinedNote(r.joinedFrom, "another incident record, shown below");
}

async function investigateRecord(
  c: IncidentIpc,
  a: Extract<IncidentArgs, { verb: "investigate" }>,
  sink: IncidentSink,
): Promise<number> {
  await declareCliClientKind(c);
  const live = a.live === true ? { live: true, ...budgetParam(a.liveBudget) } : {};
  if (a.synthesize === true) return investigateSynthesized(c, a.id, a.json, sink, live);
  const r = await c.call<InvestigateReply>(
    a.live === true ? "incident.investigateLive" : "incident.investigate",
    a.live === true ? { id: a.id, ...budgetParam(a.liveBudget) } : { id: a.id },
  );
  if (a.json) sink.out(`${JSON.stringify(r)}\n`);
  else sink.out(`${investigationJoinedNote(r)}${cleanMarkdown(r.markdown).trimEnd()}\n`);
  return 0;
}

type SynthesizedReply = {
  markdown: string;
  synthesis: { attempted: boolean; used?: boolean; reason?: string; model?: string };
  joinedFrom?: string;
};

/** The note under a model-assisted investigation: what the model did, or why this is the deterministic one. */
function synthesisNote(s: SynthesizedReply["synthesis"]): string {
  if (s.attempted === false) {
    if (s.reason === "nothing_to_rewrite") {
      return "There was no prose to rewrite, so no model was called; this is the deterministic investigation.";
    }
    return `No model was used (${stripTerminalText(s.reason ?? "unavailable")}); this is the deterministic investigation.`;
  }
  if (s.reason === "unchanged") {
    return "The model returned the investigation unchanged, so nothing was rewritten; this is the deterministic investigation.";
  }
  if (s.used === true) {
    return `Prose sections rewritten by ${stripTerminalText(s.model ?? "the model")}. Actions, leads, gaps and freshness are the index's own.`;
  }
  return `The model's rewrite was not used (${stripTerminalText(s.reason ?? "unknown")}); this is the deterministic investigation.`;
}

function budgetParam(seconds: number | undefined): { budgetSeconds?: number } {
  return seconds === undefined ? {} : { budgetSeconds: seconds };
}

async function investigateSynthesized(
  c: IncidentIpc,
  id: string,
  json: boolean,
  sink: IncidentSink,
  live: { live?: boolean; budgetSeconds?: number },
): Promise<number> {
  const r = await c.call<SynthesizedReply>("incident.investigateSynthesize", { id, ...live });
  if (json)
    sink.out(`${JSON.stringify(r)}
`);
  else
    sink.out(`${investigationJoinedNote(r)}${cleanMarkdown(r.markdown).trimEnd()}

${synthesisNote(r.synthesis)}
`);
  return 0;
}

async function showDebt(
  c: IncidentIpc,
  a: Extract<IncidentArgs, { verb: "debt" }>,
  sink: IncidentSink,
): Promise<number> {
  await declareCliClientKind(c);
  const r = await c.call<DebtReplyLike>("incident.debt", {
    ...(a.since === undefined ? {} : { since: a.since }),
    ...(a.untouched === undefined ? {} : { untouched: a.untouched }),
    ...(a.minIncidents === undefined ? {} : { minIncidents: a.minIncidents }),
    ...(a.limit === undefined ? {} : { limit: a.limit }),
  });
  if (a.json) sink.out(`${JSON.stringify(r)}\n`);
  else sink.out(`${formatDebt(r)}\n`);
  // A missing configuration is exit 1; no incident is a healthy state (the text never says "no debt").
  return r.status === "no_roots" ? 1 : 0;
}

async function showFindings(
  c: IncidentIpc,
  a: Extract<IncidentArgs, { verb: "findings" }>,
  sink: IncidentSink,
): Promise<number> {
  await declareCliClientKind(c);
  const r = await c.call<FindingsReplyLike>("incident.findings", {
    ...(a.all ? { all: true } : {}),
    ...(a.limit === undefined ? {} : { limit: a.limit }),
  });
  if (a.json) sink.out(`${JSON.stringify(r)}\n`);
  else sink.out(`${formatFindings(r, a.all)}\n`);
  return 0;
}

/** What the scanners report open on the record's service, and the command of the brief about it. */
function openRiskLine({ openRisk, summary }: NonNullable<GetReply["record"]>): string {
  if (openRisk === undefined || openRisk === null) return "";
  const counted =
    openRisk.status === "ok"
      ? `${String(openRisk.critical)} critical, ${String(openRisk.high)} high`
      : "could not be counted this time";
  return `\nOpen findings in this service's repositories now: ${counted}. More: nimbus incident security ${stripTerminalText(summary.id)}\n`;
}

type LiveBlock = { status: "ok"; markdown: string } | { status: "unavailable" } | null | undefined;

function liveBlock(block: LiveBlock, unavailable: string): string {
  if (!block) return "";
  const text = block.status === "ok" ? cleanMarkdown(block.markdown).trimEnd() : unavailable;
  return `\n${text}\n`;
}

function printRecord(
  got: NonNullable<GetReply["record"]>,
  sink: IncidentSink,
  nowMs: number,
  note: string,
): void {
  // Both are live, after the stored Markdown (the stored record never holds them).
  const candidates = liveBlock(
    got.candidates,
    "The deployments that may matter to this record could not be worked out.",
  );
  const cascade = liveBlock(got.cascade, "The other open records could not be ranked this time.");
  const related = got.related ? `\n${cleanMarkdown(got.related.markdown).trimEnd()}\n` : "";
  const risk = openRiskLine(got);
  sink.out(
    `${cleanMarkdown(got.markdown).trimEnd()}\n${related}${candidates}${cascade}${risk}\n${note}${recordFooter(got.summary, nowMs)}\n`,
  );
}

type ShowArgs = Extract<IncidentArgs, { verb: "show" }>;

async function showRecord(
  c: IncidentIpc,
  a: ShowArgs,
  sink: IncidentSink,
  nowMs: number,
): Promise<number> {
  await declareCliClientKind(c);
  if (a.own === true) return await showOwnRecord(c, a, sink, nowMs);
  let got = await c.call<GetReply>("incident.get", { id: a.id });
  let note = "";
  if (got.record === null && got.reason === "not_assembled" && got.triggerItemId !== undefined) {
    const { triggerItemId } = got;
    await c.call<AssembleReply>("incident.assemble", { id: triggerItemId });
    // By the item, not by the new record: the answer then says whether the alert joined it.
    got = await c.call<GetReply>("incident.get", { id: triggerItemId });
    note =
      "Assembled on demand just now (it was below the automatic severity rule or not yet assembled).\n";
  }
  return printShown(got, a, sink, nowMs, note);
}

/** `--own`: the alert gets its record first, then that one is shown. */
async function showOwnRecord(
  c: IncidentIpc,
  a: ShowArgs,
  sink: IncidentSink,
  nowMs: number,
): Promise<number> {
  const made = await c.call<AssembleReply>("incident.assemble", { id: a.id, own: true });
  const got = await c.call<GetReply>("incident.get", { id: made.record.id });
  const note =
    made.outcome === "created"
      ? "This alert has a record of its own now.\n"
      : "This alert already had a record of its own.\n";
  return printShown(got, a, sink, nowMs, note);
}

function printShown(
  got: GetReply,
  a: ShowArgs,
  sink: IncidentSink,
  nowMs: number,
  note: string,
): number {
  if (a.json) {
    sink.out(`${JSON.stringify(got)}\n`);
    return got.record === null ? 1 : 0;
  }
  if (got.record === null) {
    sink.err("No incident, alert or issue with that id is in the index.\n");
    return 1;
  }
  if (got.joinedFrom !== undefined) {
    const source = stripTerminalText(got.record.summary.triggerService);
    sink.out(joinedNote(got.joinedFrom, `the record of ${source} below`));
  }
  printRecord(got.record, sink, nowMs, note);
  return 0;
}

/** No terminal: the default when the caller passes none. */
const NO_TTY: { readonly stdin: boolean; readonly stdout: boolean } = Object.freeze({
  stdin: false,
  stdout: false,
});

export async function runIncidentWith(
  c: IncidentIpc,
  a: IncidentArgs,
  sink: IncidentSink,
  nowMs: number = Date.now(),
  tty: { readonly stdin: boolean; readonly stdout: boolean } = NO_TTY,
): Promise<number> {
  try {
    if (a.verb === "remediate" || a.verb === "undo" || a.verb === "advisory") {
      await declareCliClientKind(c);
      return await runRemediation(c, a, sink, tty);
    }
    if (a.verb === "list") return await listRecords(c, a, sink);
    if (a.verb === "timeline") return await showTimeline(c, a, sink);
    if (a.verb === "investigate") return await investigateRecord(c, a, sink);
    if (a.verb === "debt") return await showDebt(c, a, sink);
    if (a.verb === "findings") return await showFindings(c, a, sink);
    return await showRecord(c, a, sink, nowMs);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if ("json" in a && a.json) sink.out(`${JSON.stringify({ error: msg })}\n`);
    else sink.err(`${stripTerminalText(msg)}\n`);
    return 1;
  }
}

export async function runIncidentCommand(args: string[]): Promise<void> {
  // IC7a: the post-mortem draft and push have their own flags, exit codes and (for the push) approval timeout.
  if (args[0] === "postmortem") return runPostmortemCommand(args.slice(1));
  // Phase 12 Wave 3: the security brief, served as every brief is (a notification, not an answer).
  if (args[0] === "security") return runIncidentSecurityCommand(args.slice(1));
  // IC9b: the update draft, send and queue have their own flags and (for the send) approval timeout.
  if (args[0] === "update") return runUpdateCommand(args.slice(1));
  if (args[0] === "causes") return runCausesCommand(args.slice(1));
  // IC6: the owner's runbooks; a step blocks on the executor's prompt, which only a person answers.
  if (args[0] === "runbook") return runRunbookCommand(args.slice(1));
  const a = parseIncidentArgs(args);
  if (a === undefined) {
    process.stderr.write(`${INCIDENT_USAGE}\n`);
    throw new CliExit(1);
  }
  // A run or an undo blocks on the executor's prompt, which only a person answers: the long budget and a
  // consent choice that ignores NIMBUS_SCRIPT_CONSENT_SOURCE (as `nimbus approvals <id>`).
  const asksOwner = (a.verb === "remediate" && a.pick !== undefined) || a.verb === "undo";
  // A synthesis waits on a model, and a live read on the backend: the long budget for each, as a run waits on the owner.
  const asksModel = a.verb === "investigate" && (a.synthesize === true || a.live === true);
  const longWait = asksModel ? { requestTimeoutMs: BATCH_RPC_TIMEOUT_MS } : undefined;
  const gatewayOptions = asksOwner
    ? { consent: { kind: "human" as const }, requestTimeoutMs: BATCH_RPC_TIMEOUT_MS }
    : longWait;
  const code = await withGatewayIpc(
    (c) =>
      runIncidentWith(
        c,
        a,
        {
          out: (s) => process.stdout.write(s),
          err: (s) => process.stderr.write(s),
        },
        Date.now(),
        { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true },
      ),
    getCliBasePaths(),
    gatewayOptions,
  );
  if (code !== 0) throw new CliExit(code);
}
