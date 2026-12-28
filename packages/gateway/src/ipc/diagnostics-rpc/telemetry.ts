/** `telemetry.*`: the preview of what would be sent and the local marker file that turns it off. */

import { existsSync, lstatSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { collectIndexMetrics } from "../../db/metrics.ts";
import { buildTelemetryPreview } from "../../telemetry/collector.ts";
import { DiagnosticsRpcError } from "../diagnostics-rpc-error.ts";
import { type DiagnosticsRpcContext, type DiagnosticsRpcOutcome, requireDb } from "./context.ts";

/** The recorder's percentiles as `buildTelemetryPreview` params; empty when none is wired. */
function agentLatencyPreviewParams(ctx: DiagnosticsRpcContext): {
  agentInvocationLatencyP50Ms?: number;
  agentInvocationLatencyP95Ms?: number;
} {
  const p = ctx.agentLatencyRecorder?.percentiles();
  return p === undefined
    ? {}
    : { agentInvocationLatencyP50Ms: p.p50Ms, agentInvocationLatencyP95Ms: p.p95Ms };
}

function assertTelemetryDisablePathSafe(path: string): void {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      throw new DiagnosticsRpcError(
        -32603,
        "Refusing to write telemetry marker: path is a symlink",
      );
    }
  } catch (e: unknown) {
    if (e instanceof DiagnosticsRpcError) {
      throw e;
    }
    if (e !== null && typeof e === "object" && "code" in e && e.code === "ENOENT") {
      return;
    }
    throw e;
  }
}

function resolvedPathOrLogical(dir: string): string {
  const logical = resolve(dir);
  try {
    return realpathSync(logical);
  } catch {
    return logical;
  }
}

function isResolvedDirUnderOsTemp(candidate: string): boolean {
  const tmpRoot = resolvedPathOrLogical(tmpdir());
  const dir = resolvedPathOrLogical(candidate);
  if (dir === tmpRoot) {
    return true;
  }
  const rel = relative(tmpRoot, dir);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function rpcTelemetryDisableMark(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  if (isResolvedDirUnderOsTemp(ctx.dataDir)) {
    throw new DiagnosticsRpcError(
      -32603,
      "Refusing to write telemetry marker: data directory must not be under the OS temporary directory",
    );
  }
  const p = join(ctx.dataDir, ".nimbus-telemetry-disabled");
  assertTelemetryDisablePathSafe(p);
  writeFileSync(p, `${String(Date.now())}\n`, { mode: 0o600 });
  return { kind: "hit", value: { ok: true } };
}

export function rpcTelemetryPreview(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  if (existsSync(join(ctx.dataDir, ".nimbus-telemetry-disabled"))) {
    return {
      kind: "hit",
      value: {
        disabled: true,
        message: "Telemetry disabled via nimbus telemetry disable (local marker file).",
      },
    };
  }
  const d = requireDb(ctx);
  const m = collectIndexMetrics(d);
  return {
    kind: "hit",
    value: buildTelemetryPreview({
      nimbusVersion: ctx.gatewayVersion,
      queryLatencyP50Ms: m.queryLatencyP50Ms,
      queryLatencyP95Ms: m.queryLatencyP95Ms,
      queryLatencyP99Ms: m.queryLatencyP99Ms,
      db: d,
      ...agentLatencyPreviewParams(ctx),
    }),
  };
}

export function rpcTelemetryGetStatus(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const disabled = existsSync(join(ctx.dataDir, ".nimbus-telemetry-disabled"));
  if (disabled) return { kind: "hit", value: { enabled: false } };
  if (ctx.localIndex === undefined) {
    return { kind: "hit", value: { enabled: true } };
  }
  const d = ctx.localIndex.getDatabase();
  const m = collectIndexMetrics(d);
  const preview = buildTelemetryPreview({
    nimbusVersion: ctx.gatewayVersion,
    queryLatencyP50Ms: m.queryLatencyP50Ms,
    queryLatencyP95Ms: m.queryLatencyP95Ms,
    queryLatencyP99Ms: m.queryLatencyP99Ms,
    db: d,
    ...agentLatencyPreviewParams(ctx),
  });
  return { kind: "hit", value: { enabled: true, ...preview } };
}

export function rpcTelemetrySetEnabled(
  params: unknown,
  ctx: DiagnosticsRpcContext,
): DiagnosticsRpcOutcome {
  const p = params as { enabled?: unknown } | null;
  if (p === null || typeof p.enabled !== "boolean") {
    throw new DiagnosticsRpcError(-32602, "telemetry.setEnabled requires enabled:boolean");
  }
  const markerPath = join(ctx.dataDir, ".nimbus-telemetry-disabled");
  if (p.enabled) {
    if (existsSync(markerPath)) {
      assertTelemetryDisablePathSafe(markerPath);
      unlinkSync(markerPath);
    }
  } else {
    assertTelemetryDisablePathSafe(markerPath);
    writeFileSync(markerPath, `${String(Date.now())}\n`, { mode: 0o600 });
  }
  return { kind: "hit", value: { enabled: p.enabled } };
}
