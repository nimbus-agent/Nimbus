import type { IPCClient } from "../ipc-client/index.ts";
import { readFolderNotices } from "../lib/folder-notice.ts";
import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { readGatewayState } from "../lib/gateway-process.ts";
import {
  type HoneytokenNotice,
  honeytokenNoticeLines,
  readHoneytokenNotice,
} from "../lib/honeytoken-notice.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { storageLines } from "../lib/storage-lines.ts";
import { getCliBasePaths } from "../paths.ts";

type ConnectorHealthRow = {
  connectorId?: unknown;
  state?: unknown;
  retryAfterMs?: unknown;
  backoffUntilMs?: unknown;
  lastError?: unknown;
};

type IndexMetricsBrief = {
  totalItems?: unknown;
  itemCountByService?: unknown;
  queryLatencyP95Ms?: unknown;
  prFileCoverage?: unknown;
};

type DiagSnapshot = {
  connectorHealth?: unknown;
  index?: unknown;
};

function printEmbeddingBackfill(emb: { done: number; total: number } | null | undefined): void {
  if (emb !== undefined && emb !== null && emb.total > 0) {
    console.log(`Embedding backfill: ${String(emb.done)} / ${String(emb.total)}`);
  }
}

function printAgentLimits(limits: GatewayPing["agentLimits"] | null): void {
  if (limits !== undefined && typeof limits === "object" && limits !== null) {
    console.log(
      `Agent limits: depth=${String(limits.maxAgentDepth)}  tool-calls/session=${String(limits.maxToolCallsPerSession)}`,
    );
  }
}

/**
 * A count is only printable if it is a finite, non-negative integer. `typeof x === "number"` alone
 * is not that test: it admits `NaN`, `Infinity`, `-1` and `2.5`, which reach the user as
 * "PR file coverage: NaN / Infinity". The payload crosses an IPC seam, so its shape is external
 * data and gets checked rather than trusted.
 */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function printPrFileCoverage(raw: unknown): void {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return;
  }
  const c = raw as { covered?: unknown; totalPrs?: unknown; truncated?: unknown };
  if (!isCount(c.covered) || !isCount(c.totalPrs)) {
    return;
  }
  // `truncated` is optional in a way the other two are not — a payload omitting it is read as
  // zero — but a PRESENT value still has to be a count, so a malformed one suppresses the line
  // rather than silently degrading to 0 and printing a coverage figure beside it.
  if (c.truncated !== undefined && !isCount(c.truncated)) {
    return;
  }
  const trunc = c.truncated ?? 0;
  // Internally inconsistent counts: `covered` is PRs with a coverage row and `totalPrs` is all
  // indexed PRs, so covered can never exceed it; `truncated` counts a SUBSET of the covered rows.
  // Either inversion means the payload does not describe a real index state, and printing it
  // would present a nonsense ratio with the same confidence as a true one.
  if (c.covered > c.totalPrs || trunc > c.covered) {
    return;
  }
  // No PRs indexed at all: the line would read "0 / 0" and imply a problem where there is none.
  if (c.totalPrs === 0) {
    return;
  }
  const suffix = trunc > 0 ? ` (${String(trunc)} truncated)` : "";
  console.log(`PR file coverage: ${String(c.covered)} / ${String(c.totalPrs)}${suffix}`);
}

/**
 * `diag.snapshot` is now fetched on the DEFAULT status too, because the PR file-coverage line
 * prints unconditionally beside `Embedding backfill:` (design spec § 7) rather than behind
 * `--verbose` — a user cannot be asked to already suspect a problem before the line that tells
 * them whether there is one.
 *
 * That makes the call's failure mode matter. `diag.snapshot` throws "Local index is not
 * available" whenever the gateway has no local index (`ipc/diagnostics-rpc.ts`'s
 * `requireLocalIndex`, reached via `requireDb`), and turning a plain `nimbus status` into the
 * "state exists but IPC failed" line over an optional extra line would be a bad trade — so a
 * failure is swallowed here and no coverage line prints. Under `--verbose` it is rethrown: every
 * verbose section is snapshot-derived, so there swallowing would hide the whole output.
 */
async function fetchDiagSnapshot(
  client: IPCClient,
  verbose: boolean,
): Promise<DiagSnapshot | null> {
  try {
    return await client.call<DiagSnapshot>("diag.snapshot", {});
  } catch (e) {
    if (verbose) {
      throw e;
    }
    return null;
  }
}

function indexMetricsOf(snap: DiagSnapshot): IndexMetricsBrief | null {
  const idx = snap.index;
  if (idx === null || typeof idx !== "object" || Array.isArray(idx)) {
    return null;
  }
  return idx as IndexMetricsBrief;
}

function printVerboseIndexMetrics(snap: DiagSnapshot): void {
  const m = indexMetricsOf(snap);
  if (m === null) {
    return;
  }
  // One decimal: the gateway's figure is a float (`17.629540000003164`), and the digits past the
  // first are noise in a line a person reads.
  const p95 =
    typeof m.queryLatencyP95Ms === "number" && Number.isFinite(m.queryLatencyP95Ms)
      ? m.queryLatencyP95Ms.toFixed(1)
      : "—";
  const total =
    typeof m.totalItems === "number" && Number.isFinite(m.totalItems) ? m.totalItems : "—";
  console.log("");
  console.log(`Index: total items=${String(total)}  query p95=${String(p95)} ms`);
  const bySvc = m.itemCountByService;
  if (bySvc !== null && typeof bySvc === "object" && !Array.isArray(bySvc)) {
    console.log("Items by service:");
    for (const [k, v] of Object.entries(bySvc)) {
      console.log(`  ${k}: ${String(v)}`);
    }
  }
}

/** The health state of a connector that has no credentials or configuration yet. */
const NOT_CONFIGURED = "not_configured";

/**
 * One connector's line, and whether "not configured" is all it says. That second fact is read from
 * the row's fields, never from the text: `lastError` is the provider's own words and ends the
 * line, so a text match would hide an error that happened to end with the state's name.
 */
function formatConnectorHealthLine(row: unknown): { text: string; onlyNotSetUp: boolean } | null {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    return null;
  }
  const r = row as ConnectorHealthRow;
  const id = typeof r.connectorId === "string" ? r.connectorId : "?";
  const st = typeof r.state === "string" ? r.state : "?";
  const ra =
    typeof r.retryAfterMs === "number" && Number.isFinite(r.retryAfterMs)
      ? ` retry_after=${new Date(r.retryAfterMs).toISOString()}`
      : "";
  const bu =
    typeof r.backoffUntilMs === "number" && Number.isFinite(r.backoffUntilMs)
      ? ` backoff_until=${new Date(r.backoffUntilMs).toISOString()}`
      : "";
  const err = typeof r.lastError === "string" ? r.lastError : "";
  const errSuffix = err === "" ? "" : ` err=${err}`;
  const detail = `${ra}${bu}${errSuffix}`;
  return { text: `  ${id}: ${st}${detail}`, onlyNotSetUp: st === NOT_CONFIGURED && detail === "" };
}

function printVerboseConnectorHealth(snap: DiagSnapshot): void {
  const ch = snap.connectorHealth;
  if (!Array.isArray(ch) || ch.length === 0) {
    return;
  }
  console.log("");
  console.log("Connector health:");
  // A connector nobody set up has nothing to report, and a fresh install has about a hundred of
  // them: they are counted in one line, so the connectors that do have a state can be seen.
  let notSetUp = 0;
  for (const row of ch) {
    const line = formatConnectorHealthLine(row);
    if (line === null) continue;
    if (line.onlyNotSetUp) notSetUp += 1;
    else console.log(line.text);
  }
  if (notSetUp > 0) {
    const noun = notSetUp === 1 ? "connector is" : "connectors are";
    console.log(`  ${String(notSetUp)} ${noun} not set up (nimbus connector list names them)`);
  }
}

function printDriftHints(lines: string[]): void {
  console.log("");
  console.log("Drift hints (indexed counts / IaC snapshot — not full state reconciliation):");
  for (const line of lines) {
    console.log(`  ${line}`);
  }
}

type GatewayPing = {
  version: string;
  uptime: number;
  embeddingBackfill?: { done: number; total: number } | null;
  agentLimits?: { maxAgentDepth: number; maxToolCallsPerSession: number };
  drift?: { lines: string[] };
};

type GatewayState = { pid?: number; socketPath: string; logPath?: string };

/**
 * The `nimbus status --json` document. Every key is always present — absent data is `null`, never
 * a missing key — so `jq '.version'` never has to guard for existence. `running` means "the state
 * file exists AND `gateway.ping` answered".
 *
 * There are two distinct not-running cases and only ONE of them produces a document:
 *
 * - **No state file** — `running: false`, `error: null`, everything else `null`, exit `0`.
 * - **Connected, but `gateway.ping` failed** — `running: false` with the IPC message in `error`,
 *   the JSON form of the human "state exists but IPC failed" line. This is the narrow case of a
 *   gateway that is listening but wedged, or one that dies mid-call.
 *
 * A **stale state file whose socket has no listener** is neither: `runStatus` connects before it
 * ever reaches this shape, so the connect rejection (`ENOENT` on a Windows named pipe,
 * `ECONNREFUSED` on a Unix socket) propagates out of the command to the top-level handler in
 * `index.ts`, which writes it to stderr and sets exit `1`. Nothing is written to stdout — no
 * partial document, no `running: false`. That is `--json` honouring the documented contract that a
 * command which *fails* emits no JSON at all, and it is indistinguishable from what plain
 * `nimbus status` does with the same stale file — zero stdout bytes, the same stderr line, exit `1`
 * — because the connect sits outside {@link runStatusImpl}'s try/catch on both paths. Callers must
 * check the exit code before parsing stdout. Pinned by the two stale-state-file tests in the
 * `nimbus status --json` suite.
 */
export type StatusJson = {
  running: boolean;
  pid: number | null;
  socketPath: string | null;
  logPath: string | null;
  version: string | null;
  uptimeMs: number | null;
  agentLimits: { maxAgentDepth: number; maxToolCallsPerSession: number } | null;
  embeddingBackfill: { done: number; total: number } | null;
  drift: { lines: string[] } | null;
  index: unknown;
  connectorHealth: unknown;
  honeytokens: HoneytokenNotice | null;
  error: string | null;
};

function baseStatusJson(state?: GatewayState): StatusJson {
  return {
    running: false,
    pid: state?.pid ?? null,
    socketPath: state?.socketPath ?? null,
    logPath: state?.logPath === undefined || state.logPath === "" ? null : state.logPath,
    version: null,
    uptimeMs: null,
    agentLimits: null,
    embeddingBackfill: null,
    drift: null,
    index: null,
    connectorHealth: null,
    honeytokens: null,
    error: null,
  };
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function runStatusJson(
  client: IPCClient,
  state: GatewayState,
  opts: { wantDrift: boolean; verbose: boolean },
): Promise<void> {
  const payload = baseStatusJson(state);
  try {
    const ping = await client.call<GatewayPing>(
      "gateway.ping",
      opts.wantDrift ? { includeDrift: true } : {},
    );
    payload.running = true;
    payload.honeytokens = await readHoneytokenNotice(client);
    payload.version = ping.version;
    payload.uptimeMs = ping.uptime;
    payload.agentLimits = ping.agentLimits ?? null;
    payload.embeddingBackfill = ping.embeddingBackfill ?? null;
    if (opts.verbose) {
      const snap = await client.call<DiagSnapshot>("diag.snapshot", {});
      payload.index = snap.index ?? null;
      payload.connectorHealth = snap.connectorHealth ?? null;
    }
    if (opts.wantDrift && ping.drift !== undefined && Array.isArray(ping.drift.lines)) {
      payload.drift = { lines: ping.drift.lines };
    }
  } catch (e) {
    payload.error = e instanceof Error ? e.message : String(e);
  }
  printJson(payload);
}

function printSnapshot(snap: DiagSnapshot, verbose: boolean): void {
  printPrFileCoverage(indexMetricsOf(snap)?.prFileCoverage);
  for (const line of storageLines(snap.index)) console.log(line);
  if (!verbose) return;
  printVerboseIndexMetrics(snap);
  printVerboseConnectorHealth(snap);
}

export async function runStatusImpl(
  client: IPCClient,
  state: GatewayState,
  opts: { wantDrift: boolean; verbose: boolean; json?: boolean },
): Promise<void> {
  const { wantDrift, verbose } = opts;
  if (opts.json === true) {
    await runStatusJson(client, state, { wantDrift, verbose });
    return;
  }
  try {
    const ping = await client.call<GatewayPing>(
      "gateway.ping",
      wantDrift ? { includeDrift: true } : {},
    );
    for (const line of honeytokenNoticeLines(await readHoneytokenNotice(client))) console.log(line);
    console.log(`Gateway: running (pid ${String(state.pid)})`);
    console.log(`Version: ${ping.version}`);
    console.log(`Uptime:  ${String(Math.round(ping.uptime / 1000))}s`);
    printAgentLimits(ping.agentLimits);
    printEmbeddingBackfill(ping.embeddingBackfill);
    const snap = await fetchDiagSnapshot(client, verbose);
    if (snap !== null) printSnapshot(snap, verbose);
    for (const notice of await readFolderNotices(client)) console.log(notice.line);
    if (wantDrift && ping.drift !== undefined && Array.isArray(ping.drift.lines)) {
      printDriftHints(ping.drift.lines);
    }
    console.log(`Socket:  ${state.socketPath}`);
    if (state.logPath !== undefined && state.logPath !== "") {
      console.log(`Log:     ${state.logPath}`);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`Gateway: state exists but IPC failed — ${msg}`);
  }
}

export async function runStatus(args: string[]): Promise<void> {
  const json = args.includes("--json");
  const paths = getCliBasePaths();
  const state = await readGatewayState(paths);
  if (state === undefined) {
    if (json) {
      printJson(baseStatusJson());
      return;
    }
    console.log("Gateway: not running (no state file)");
    return;
  }

  const wantDrift = args.includes("--drift");
  const verbose = args.includes("--verbose");

  const client = new ProvingIpcClient(state.socketPath);
  try {
    try {
      await client.connect();
    } catch {
      // A state file whose socket nothing listens on: the gateway crashed or was killed. Say so
      // in the words every other command uses, naming the stale pid, instead of the raw
      // `connect ENOENT` pipe error (P2-15). Still a failure: exit 1, nothing on stdout.
      throw new Error(
        `${gatewayNotRunningMessage(paths.demo === true)}\n` +
          `  gateway.json names pid ${String(state.pid)}, but nothing is listening on ${state.socketPath} (stale state file).`,
      );
    }
    await runStatusImpl(client, state, { wantDrift, verbose, json });
  } finally {
    await client.disconnect().catch(() => {});
  }
}
