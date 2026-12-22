import type { Database } from "bun:sqlite";
import path from "node:path";
import {
  DEFAULT_NIMBUS_SECURITY_TOML,
  loadNimbusSecurityFromConfigDir,
} from "../config/nimbus-toml.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { lookupBlame } from "../security/blame-store.ts";
import {
  type BlameResolution,
  type ScanItem,
  type SecurityFinding,
  scanItemsForSecrets,
} from "../security/scan.ts";
import {
  parseScanRoot,
  SCOPED_SERVICE,
  ScanRootInvalidError,
  type ScanScope,
  scanScopeFor,
} from "../security/scan-scope.ts";
import { effectivePatterns } from "../security/secret-patterns.ts";
import { LongRunningJobRegistry } from "./_lib/long-running.ts";

export class SecurityRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "SecurityRpcError";
    this.rpcCode = rpcCode;
  }
}

export interface SecurityRpcContext {
  readonly db: Database;
  readonly nowMs?: () => number;
  readonly notify?: (method: string, payload: Record<string, unknown>) => void;
  readonly configDir?: string;
}

export interface SecurityScanParams {
  readonly service?: string;
  readonly extended?: boolean;
  /** An absolute folder or file: only indexed code inside it is scanned. */
  readonly root?: string;
}

export interface SkippedConnector {
  readonly service: string;
  readonly depth: "metadata_only";
}

export interface SecurityScanResult {
  readonly scanned_at_ms: number;
  readonly items_scanned: number;
  readonly items_skipped_depth: number;
  readonly findings_count: number;
  readonly muted_count: number;
  readonly findings: readonly SecurityFinding[];
  readonly skipped_connectors: readonly SkippedConnector[];
  /** True when the scan was cancelled: the counts and findings cover only what it reached. */
  readonly cancelled: boolean;
  /** The normalised folder the scan was scoped to; absent on an unscoped scan. */
  readonly root?: string;
}

interface ItemRow {
  rid: number;
  id: string;
  service: string;
  type: string;
  title: string;
  body_preview: string | null;
  metadata: string | null;
  modified_at: number;
  url: string | null;
  external_id: string;
}

const PAGE_ROWS = 500;

interface ScanFilter {
  readonly service?: string;
  readonly scope?: ScanScope;
}

/** One keyset page of scannable rows after `afterRowid` (no statement is held across a yield). */
function scannablePage(db: Database, f: ScanFilter, afterRowid: number): ItemRow[] {
  const where = ["COALESCE(s.depth, 'summary') != 'metadata_only'", "i.rowid > ?"];
  const args: Array<string | number> = [afterRowid];
  if (f.service !== undefined && f.service !== "") {
    where.push("i.service = ?");
    args.push(f.service);
  }
  if (f.scope !== undefined) {
    where.push("i.service = ?");
    args.push(SCOPED_SERVICE);
  }
  return db
    .query(
      `SELECT i.rowid AS rid, i.id, i.service, i.type, i.title, i.body_preview, i.metadata,
              i.modified_at, i.url, i.external_id
         FROM item AS i
         LEFT JOIN sync_state AS s ON s.connector_id = i.service
        WHERE ${where.join(" AND ")}
        ORDER BY i.rowid
        LIMIT ${String(PAGE_ROWS)}`,
    )
    .all(...args) as ItemRow[];
}

function toScanItem(row: ItemRow): ScanItem {
  return {
    id: row.id,
    service: row.service,
    type: row.type,
    title: row.title,
    body_preview: row.body_preview,
    metadata: row.metadata,
    modified_at: row.modified_at,
    url: row.url,
    external_id: row.external_id,
  };
}

function countScannableItems(db: Database, service?: string): number {
  const where = ["COALESCE(s.depth, 'summary') != 'metadata_only'"];
  const args: string[] = [];
  if (service !== undefined && service !== "") {
    where.push("i.service = ?");
    args.push(service);
  }
  const row = db
    .query(
      `SELECT COUNT(*) AS n FROM item AS i
         LEFT JOIN sync_state AS s ON s.connector_id = i.service
        WHERE ${where.join(" AND ")}`,
    )
    .get(...args) as { n: number } | undefined;
  return row?.n ?? 0;
}

function blameResolverFor(
  db: Database,
): (item: ScanItem, absLine: number) => BlameResolution | null {
  return (item, absLine) => {
    if (item.metadata === null) return null;
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(item.metadata) as Record<string, unknown>;
    } catch {
      return null;
    }
    // lane-census: scope=code_symbol service=filesystem
    const repoRoot = meta["repoRoot"];
    // lane-census: scope=code_symbol service=filesystem
    const file = meta["file"];
    if (typeof repoRoot !== "string" || typeof file !== "string") return null;
    return lookupBlame(db, repoRoot, file, absLine);
  };
}

/**
 * The metadata-only connectors the scan could not read. A scan narrowed to one service, or to a folder
 * (the filesystem connector), reports only that connector, never the others' names and counts.
 */
function loadSkippedDepth(
  db: Database,
  only?: string,
): {
  skipped_connectors: SkippedConnector[];
  items_skipped_depth: number;
} {
  const services = (
    db
      .query(
        `SELECT connector_id FROM sync_state WHERE depth = 'metadata_only' ORDER BY connector_id ASC`,
      )
      .all() as Array<{ connector_id: string }>
  ).filter((r) => only === undefined || r.connector_id === only);
  if (services.length === 0) return { skipped_connectors: [], items_skipped_depth: 0 };

  const skipped_connectors: SkippedConnector[] = services.map((r) => ({
    service: r.connector_id,
    depth: "metadata_only" as const,
  }));

  const placeholders = services.map(() => "?").join(", ");
  const row = db
    .query(`SELECT COUNT(*) AS n FROM item WHERE service IN (${placeholders})`)
    .get(...services.map((s) => s.connector_id)) as { n: number } | undefined;

  return { skipped_connectors, items_skipped_depth: row?.n ?? 0 };
}

export interface RunSecurityScanOptions {
  readonly nowMs: number;
  readonly configDir?: string;
  readonly service?: string;
  readonly extended?: boolean;
  /** A root already validated by `parseScanRoot`. */
  readonly root?: string;
  /** Test seam: which path rules the root follows (default: this platform's). */
  readonly pathApi?: "posix" | "win32";
  /** How long the scan runs before it yields to the event loop (default 25 ms). */
  readonly sliceMs?: number;
  /** Test seam: called after each yield. */
  readonly onSlice?: () => void;
}

const PROGRESS_EVERY = 200;
const DEFAULT_SLICE_MS = 25;

/** A macrotask turn, so the reply naming the job and any `security.scanCancel` are served first. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** The yields of one scan: `pause` yields when the slice is spent and says whether to stop. */
function scanPacer(opts: RunSecurityScanOptions, signal: AbortSignal | undefined) {
  const sliceMs = opts.sliceMs ?? DEFAULT_SLICE_MS;
  let sliceStart = Date.now();
  const aborted = (): boolean => signal?.aborted === true;
  /** Yields when the slice is spent; true when the scan should stop. */
  const pause = async (): Promise<boolean> => {
    if (Date.now() - sliceStart >= sliceMs) {
      await yieldToEventLoop();
      opts.onSlice?.();
      sliceStart = Date.now();
    }
    return aborted();
  };
  return { aborted, pause };
}

/** What one scan reads: the folder it is scoped to, the query filter, and the one connector it covers. */
interface ScanPlan {
  readonly scope: ScanScope | undefined;
  readonly filter: ScanFilter;
  /** A folder holds only filesystem items: a scan scoped to one and to another service matches nothing. */
  readonly empty: boolean;
  /** The only connector whose metadata-only depth is reported; `undefined` reports every one. */
  readonly only: string | undefined;
}

function scanPlan(opts: RunSecurityScanOptions): ScanPlan {
  const scope =
    opts.root === undefined
      ? undefined
      : scanScopeFor(opts.root, opts.pathApi === undefined ? path : path[opts.pathApi]);
  const service = opts.service === "" ? undefined : opts.service;
  const filter: ScanFilter = {
    ...(opts.service === undefined ? {} : { service: opts.service }),
    ...(scope === undefined ? {} : { scope }),
  };
  if (scope === undefined) return { scope, filter, empty: false, only: service };
  return {
    scope,
    filter,
    empty: service !== undefined && service !== SCOPED_SERVICE,
    only: SCOPED_SERVICE,
  };
}

/** The configured pattern tier and allowlist mute, with indexed blame. */
function scanRules(db: Database, opts: RunSecurityScanOptions) {
  const sec =
    opts.configDir === undefined
      ? DEFAULT_NIMBUS_SECURITY_TOML
      : loadNimbusSecurityFromConfigDir(opts.configDir);
  const allowlist = new Set(sec.allowlistFingerprints);
  const extended = opts.extended ?? sec.extendedPatterns;
  return {
    patterns: effectivePatterns(extended),
    options: { allowlist, resolveBlame: blameResolverFor(db) },
  };
}

type ScanPacer = ReturnType<typeof scanPacer>;

/** How many items a folder scan will read, a page at a time; `cancelled` when it stopped early. */
async function countInScope(
  db: Database,
  filter: ScanFilter,
  scope: ScanScope,
  pacer: ScanPacer,
): Promise<{ total: number; cancelled: boolean }> {
  let total = 0;
  let cancelled = pacer.aborted();
  for (let after = 0; !cancelled; ) {
    const page = scannablePage(db, filter, after);
    if (page.length === 0) break;
    for (const row of page) if (scope.contains(row.service, row.metadata)) total += 1;
    after = page.at(-1)?.rid ?? after;
    cancelled = await pacer.pause();
  }
  return { total, cancelled };
}

interface ScanProgressSink {
  readonly total: number;
  readonly report: ((payload: Record<string, unknown>) => void) | undefined;
}

/** Reports progress each time another `PROGRESS_EVERY` items have been scanned. */
function reportStep(progress: ScanProgressSink, scanned: number): void {
  if (scanned % PROGRESS_EVERY !== 0) return;
  progress.report?.({ scanned, total: progress.total });
}

/** Runs the patterns over every planned row, starting from `cancelled` and stopping when told to. */
async function scanRows(
  db: Database,
  plan: ScanPlan,
  rules: ReturnType<typeof scanRules>,
  nowMs: number,
  pacer: ScanPacer,
  progress: ScanProgressSink,
  cancelled: boolean,
) {
  const out = {
    findings: [] as SecurityFinding[],
    items_scanned: 0,
    muted_count: 0,
    cancelled,
  };
  for (let after = 0; !out.cancelled && !plan.empty; ) {
    const page = scannablePage(db, plan.filter, after);
    if (page.length === 0) break;
    for (const row of page) {
      after = row.rid;
      if (plan.scope !== undefined && !plan.scope.contains(row.service, row.metadata)) continue;
      const r = scanItemsForSecrets([toScanItem(row)], rules.patterns, nowMs, rules.options);
      out.findings.push(...r.findings);
      out.muted_count += r.muted_count;
      out.items_scanned += r.items_scanned;
      reportStep(progress, out.items_scanned);
      out.cancelled = await pacer.pause();
      if (out.cancelled) break;
    }
  }
  return out;
}

function appendScanAudit(db: Database, value: SecurityScanResult, scoped: boolean): void {
  appendAuditEntry(db, {
    actionType: value.cancelled ? "security.scan_cancelled" : "security.scan_completed",
    hitlStatus: "not_required",
    actionJson: JSON.stringify({
      scanned_at_ms: value.scanned_at_ms,
      items_scanned: value.items_scanned,
      items_skipped_depth: value.items_skipped_depth,
      findings_count: value.findings_count,
      muted_count: value.muted_count,
      skipped_connectors_count: value.skipped_connectors.length,
      cancelled: value.cancelled,
      scoped,
    }),
    timestamp: value.scanned_at_ms,
  });
}

/**
 * The scan core. It yields before any work (so `security.scan` replies first) and then whenever a
 * slice of `sliceMs` has passed, checking for cancellation after each yield; reads the index in keyset
 * pages (no statement held across a yield); applies the configured pattern tier and allowlist mute;
 * attaches indexed blame; emits progress; writes one audit row (`security.scan_completed` or
 * `security.scan_cancelled`); and returns the result, marked `cancelled` when it stopped early.
 */
export async function runSecurityScan(
  db: Database,
  opts: RunSecurityScanOptions,
  progress?: (payload: Record<string, unknown>) => void,
  signal?: AbortSignal,
): Promise<SecurityScanResult> {
  await yieldToEventLoop();
  const pacer = scanPacer(opts, signal);
  const rules = scanRules(db, opts);
  const plan = scanPlan(opts);
  const { skipped_connectors, items_skipped_depth } = loadSkippedDepth(db, plan.only);

  let counted = { total: 0, cancelled: pacer.aborted() };
  if (plan.scope === undefined) counted.total = countScannableItems(db, opts.service);
  else if (!plan.empty) counted = await countInScope(db, plan.filter, plan.scope, pacer);
  const { total } = counted;

  const scanned = await scanRows(
    db,
    plan,
    rules,
    opts.nowMs,
    pacer,
    { total, report: progress },
    counted.cancelled,
  );

  const value: SecurityScanResult = {
    scanned_at_ms: opts.nowMs,
    items_scanned: scanned.items_scanned,
    items_skipped_depth,
    findings_count: scanned.findings.length,
    muted_count: scanned.muted_count,
    findings: scanned.findings,
    skipped_connectors,
    cancelled: scanned.cancelled,
    ...(plan.scope === undefined ? {} : { root: plan.scope.root }),
  };
  appendScanAudit(db, value, plan.scope !== undefined);

  if (progress !== undefined) progress({ scanned: scanned.items_scanned, total });
  return value;
}

const securityScanRegistry = new LongRunningJobRegistry();

/** Cancels a running scan job; `false` when there is none by that id. The scan stops at its next slice. */
export function cancelSecurityScanJob(jobId: string): boolean {
  return securityScanRegistry.cancel(jobId);
}

/** Test seam: await a running scan job's completion. */
export function awaitSecurityScanJob(jobId: string): Promise<void> {
  return securityScanRegistry.awaitJob(jobId);
}

function parseScanParams(params: unknown): SecurityScanParams {
  if (params === null || typeof params !== "object" || Array.isArray(params)) return {};
  const rec = params as Record<string, unknown>;
  const out: { service?: string; extended?: boolean; root?: string } = {};
  if (typeof rec["service"] === "string" && rec["service"] !== "") out.service = rec["service"];
  if (rec["extended"] === true) out.extended = true;
  if (rec["root"] !== undefined) {
    try {
      out.root = parseScanRoot(rec["root"], path);
    } catch (e) {
      if (e instanceof ScanRootInvalidError)
        throw new SecurityRpcError(-32602, `params.root: ${e.message}`);
      throw e;
    }
  }
  return out;
}

/** Each index's running scan: one at a time per index, since a scan holds it for its whole pass. */
const runningScans = new WeakMap<SecurityRpcContext["db"], string>();

type SecurityRpcOutcome = { kind: "miss" } | { kind: "hit"; value: unknown };

export function dispatchSecurityRpc(
  method: string,
  params: unknown,
  ctx: SecurityRpcContext,
): Promise<SecurityRpcOutcome> {
  // Starting or cancelling a job is synchronous; `Promise.try` keeps the dispatcher's Promise
  // contract, so a `SecurityRpcError` still arrives as a rejection.
  return Promise.try(() => routeSecurityRpc(method, params, ctx));
}

function routeSecurityRpc(
  method: string,
  params: unknown,
  ctx: SecurityRpcContext,
): SecurityRpcOutcome {
  if (method === "security.scanCancel") {
    const rec =
      params !== null && typeof params === "object" ? (params as Record<string, unknown>) : {};
    const jobId = rec["jobId"];
    if (typeof jobId !== "string") {
      throw new SecurityRpcError(-32602, "params.jobId is required");
    }
    return { kind: "hit", value: { cancelled: cancelSecurityScanJob(jobId) } };
  }
  if (method !== "security.scan") return { kind: "miss" };

  const p = parseScanParams(params);
  if (runningScans.has(ctx.db)) {
    throw new SecurityRpcError(
      -32000,
      "ERR_SECURITY_SCAN_RUNNING: a secret scan is already running; wait for it, or cancel it from the connection that started it",
    );
  }
  const nowMs = (ctx.nowMs ?? (() => Date.now()))();
  const opts: RunSecurityScanOptions = {
    nowMs,
    ...(ctx.configDir === undefined ? {} : { configDir: ctx.configDir }),
    ...(p.service === undefined ? {} : { service: p.service }),
    ...(p.extended === undefined ? {} : { extended: p.extended }),
    ...(p.root === undefined ? {} : { root: p.root }),
  };
  const handle = securityScanRegistry.start({
    jobIdPrefix: "secscan",
    progressMethod: "security.scanProgress",
    doneMethod: "security.scanDone",
    errorMethod: "security.scanError",
    emit: (m, payload) => ctx.notify?.(m, payload),
    run: (progress, signal) =>
      runSecurityScan(ctx.db, opts, progress, signal).finally(() => {
        runningScans.delete(ctx.db);
      }),
  });
  runningScans.set(ctx.db, handle.jobId);
  return { kind: "hit", value: { jobId: handle.jobId } };
}
