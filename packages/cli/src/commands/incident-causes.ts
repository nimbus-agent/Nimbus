import type { IPCClient } from "../ipc-client/index.ts";
import { CliExit } from "../lib/cli-exit.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { isMethodNotFound } from "../lib/rpc-errors.ts";
import { BATCH_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { safeText } from "../lib/safe-text.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliBasePaths } from "../paths.ts";
import { scanFlags } from "./incident-flag-scan.ts";

/**
 * `nimbus incident causes`: how often the deployment that Nimbus lists first was the cause, over closed incidents.
 * Counts only, from the local index; it changes nothing about the order.
 */

export const CAUSES_USAGE_LINE = "       nimbus incident causes [--since <days>] [--json]";

const DEFAULT_DAYS = 365;
const MAX_DAYS = 3_650;
const ENOUGH = 10;

export type TruthCount = {
  readonly known: number;
  readonly unlisted: number;
  readonly outdated: number;
  readonly severalUndone: number;
  readonly comparable: number;
  readonly was: {
    readonly last: number;
    readonly earlier: number;
    readonly dependency: number;
    readonly none: number;
  };
  readonly rules: {
    readonly newest: number;
    readonly skip_unsuccessful: number;
    readonly skip_same_commit: number;
  } | null;
};

export type CauseReport = {
  readonly truncated: boolean;
  readonly closed: number;
  readonly notRead: number;
  readonly withoutCandidates: number;
  readonly unavailable: number;
  readonly workedOutNow: number;
  readonly byTruth: {
    readonly marked: TruthCount;
    readonly undone_by_people: TruthCount;
    readonly undone_by_nimbus: TruthCount;
  };
};

export type CausesArgs = { readonly json: boolean; readonly sinceDays?: number };

/** `undefined` is a usage error. */
export function parseCausesArgs(argv: readonly string[]): CausesArgs | undefined {
  const f = scanFlags(argv, new Set(["--since"]), new Set(["--json"]));
  if (f === undefined || f.id !== undefined) return undefined;
  const json = f.bools.has("--json");
  const since = f.values.get("--since");
  if (since === undefined) return { json };
  const sinceDays = /^\d{1,4}$/.test(since) ? Number(since) : 0;
  return sinceDays >= 1 && sinceDays <= MAX_DAYS ? { json, sinceDays } : undefined;
}

const HOW_TO_READ = [
  "How to read this: Nimbus offers a rollback only for the last deployment, so its own rollbacks favour that one.",
  "You mark a cause after seeing the list in the order in use, which favours what stands first.",
  "Timing only, not a proven cause.",
];

function ruleLines({ comparable, rules }: TruthCount): string[] {
  const all = String(comparable);
  if (rules === null) {
    return [
      `  Not enough data yet to compare other orders: ${all} of the ${String(ENOUGH)} incidents needed.`,
    ];
  }
  return [
    `  Tried on the same ${all} incidents:`,
    `    the last deployment (the order in use): ${String(rules.newest)} of ${all}`,
    `    the last one not reported as failed or cancelled: ${String(rules.skip_unsuccessful)} of ${all}`,
    `    the last one that brought a new commit: ${String(rules.skip_same_commit)} of ${all}`,
  ];
}

function truthLines(title: string, t: TruthCount): string[] {
  const { was } = t;
  const all = String(t.comparable);
  return [
    `${title}: ${String(t.known)}`,
    ...(t.unlisted === 0
      ? []
      : [
          `  ${String(t.unlisted)} ${t.unlisted === 1 ? "names" : "name"} a deployment that is no longer listed.`,
        ]),
    ...(t.outdated === 0
      ? []
      : [
          `  ${String(t.outdated)} ${t.outdated === 1 ? "says" : "say"} none of an earlier version of the list.`,
        ]),
    ...(t.severalUndone === 0
      ? []
      : [
          `  In ${String(t.severalUndone)} several deployments were undone, which does not say which one it was.`,
        ]),
    ...(t.known === 0
      ? []
      : [
          `  ${all} with one answer and two or more deployments to choose from${t.comparable === 0 ? "." : ":"}`,
        ]),
    ...(t.comparable === 0
      ? []
      : [
          `  The last deployment was right in ${String(was.last)} of ${all}, an earlier one in ${String(was.earlier)}, one of a service it depends on in ${String(was.dependency)}, none of them in ${String(was.none)}.`,
        ]),
    ...(t.known === 0 ? [] : ruleLines(t)),
    "",
  ];
}

function headLines(r: CauseReport, days: number): string[] {
  const left = [
    r.withoutCandidates === 0 ? "" : `${String(r.withoutCandidates)} without a listed deployment`,
    r.unavailable === 0 ? "" : `${String(r.unavailable)} whose service is not in the settings`,
    r.notRead === 0 ? "" : `${String(r.notRead)} that could not be read`,
  ].filter((s) => s !== "");
  return [
    `Which deployment was the cause: closed incidents of the last ${String(days)} days, ${String(r.closed)}`,
    ...(r.truncated ? [`  There are more: only the ${String(r.closed)} newest were read.`] : []),
    ...(left.length === 0 ? [] : [`  ${left.join(", ")}.`]),
    ...(r.workedOutNow === 0
      ? []
      : [
          `  For ${String(r.workedOutNow)} older ones the list was worked out now, so it may differ from what the index held then.`,
        ]),
    "",
  ];
}

function reportText(r: CauseReport, days: number): string {
  const { marked, undone_by_people, undone_by_nimbus } = r.byTruth;
  return [
    ...headLines(r, days),
    ...truthLines("Marked by you", marked),
    ...(marked.known === 0
      ? ["To mark one: nimbus incident postmortem <id> asks which deployment it was.", ""]
      : []),
    ...truthLines(
      "Undone by people before the incident closed (an earlier commit deployed again, or a merged revert)",
      undone_by_people,
    ),
    ...truthLines("Undone by a rollback that Nimbus ran", undone_by_nimbus),
    ...HOW_TO_READ,
    "",
  ].join("\n");
}

export type CausesSink = { out(s: string): void; err(s: string): void };

export async function runCausesWith(
  c: Pick<IPCClient, "call">,
  a: CausesArgs,
  sink: CausesSink,
): Promise<number> {
  try {
    await declareCliClientKind(c);
    const { sinceDays } = a;
    const r = await c.call<CauseReport>(
      "incident.causes",
      sinceDays === undefined ? {} : { sinceDays },
    );
    sink.out(a.json ? `${JSON.stringify(r)}\n` : reportText(r, sinceDays ?? DEFAULT_DAYS));
    return 0;
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    const why = isMethodNotFound(e)
      ? "The running gateway is older than this command; restart it (nimbus stop, then nimbus start)."
      : safeText(detail);
    sink.err(`${why}\n`);
    return 1;
  }
}

export async function runCausesCommand(args: readonly string[]): Promise<void> {
  const a = parseCausesArgs(args);
  if (a === undefined) {
    process.stderr.write(`Usage:\n${CAUSES_USAGE_LINE}\n`);
    throw new CliExit(1);
  }
  const code = await withGatewayIpc(
    (c) =>
      runCausesWith(c, a, {
        out: (s) => process.stdout.write(s),
        err: (s) => process.stderr.write(s),
      }),
    getCliBasePaths(),
    // Older records get their lists worked out now, which takes time on a large index.
    { requestTimeoutMs: BATCH_RPC_TIMEOUT_MS },
  );
  if (code !== 0) throw new CliExit(code);
}
