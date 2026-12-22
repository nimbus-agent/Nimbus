import type { Database } from "bun:sqlite";
import path from "node:path";
import { parseScanRoot, ScanRootInvalidError } from "../security/scan-scope.ts";
import { LongRunningJobRegistry } from "./_lib/long-running.ts";
import { type RunSecurityScanOptions, runSecurityScan } from "./security-rpc/scan.ts";

export {
  type RunSecurityScanOptions,
  runSecurityScan,
  type SecurityScanResult,
  type SkippedConnector,
} from "./security-rpc/scan.ts";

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
