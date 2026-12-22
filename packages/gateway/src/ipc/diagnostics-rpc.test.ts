import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { AskExplainRecorder } from "../engine/ask-explain-recorder.ts";
import type { AskExplainRecord } from "../engine/ask-explain-types.ts";
import { createDarwinSandboxRunner } from "../platform/sandbox/darwin.ts";
import type { SandboxRunner } from "../platform/sandbox/sandbox-runner.ts";
import { AgentLatencyRecorder } from "../telemetry/agent-latency.ts";
import type { DiagnosticsRpcContext } from "./diagnostics-rpc.ts";
import {
  buildSandboxDiagPayload,
  DiagnosticsRpcError,
  dispatchDiagnosticsRpc,
} from "./diagnostics-rpc.ts";
import { makeCtx, makeCtxWithIndex, rmTmp } from "./testing/diagnostics-rpc.test-helpers.ts";

// Pick a directory guaranteed NOT to be under the OS temp root. On most runners process.cwd() works,
// but some CI checkouts live under temp — there cwd would hit the wrong branch and the test would flake.
// Fall back to homedir(), then fail loudly if neither is usable.
function pickNonTempParent(): string {
  const tmpRoot = realpathSync(tmpdir());
  for (const candidate of [process.cwd(), homedir()]) {
    const real = realpathSync(candidate);
    const rel = relative(tmpRoot, real);
    // On Windows, relative() across drives returns an absolute path — exclude it
    // (mirrors the production guard) so a cross-drive candidate isn't misread as under-tmp.
    const isUnderTmp = rel === "" || (!rel.startsWith("..") && rel !== "." && !isAbsolute(rel));
    if (!isUnderTmp) return real;
  }
  throw new Error("No non-temp parent available for telemetry.disableMark tests");
}

function makeCtxWithRecorder(askExplainRecorder: AskExplainRecorder): DiagnosticsRpcContext {
  return {
    dataDir: "",
    configDir: "",
    consent: { pendingCount: () => 0 } as never,
    gatewayVersion: "0.0.0-test",
    startedAtMs: Date.now(),
    askExplainRecorder,
  };
}

function sampleRecord(question: string): AskExplainRecord {
  return {
    askedAt: 1_700_000_000_000,
    durationMs: 10,
    question,
    source: "local",
    persona: "standard",
    modelRoute: { provider: "ollama", model: "llama3.2", isLocal: true },
    classifier: { called: false, reason: "local preference" },
    route: "empty_index",
  };
}

describe("telemetry.getStatus", () => {
  test("returns enabled:true when marker file absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-"));
    try {
      const r = await dispatchDiagnosticsRpc("telemetry.getStatus", null, makeCtx(dir));
      expect(r.kind).toBe("hit");
      expect((r as { kind: "hit"; value: { enabled: boolean } }).value.enabled).toBe(true);
    } finally {
      rmTmp(dir);
    }
  });

  test("returns enabled:false when marker file present", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-"));
    try {
      writeFileSync(join(dir, ".nimbus-telemetry-disabled"), `${Date.now()}\n`);
      const r = await dispatchDiagnosticsRpc("telemetry.getStatus", null, makeCtx(dir));
      expect(r.kind).toBe("hit");
      expect((r as { kind: "hit"; value: { enabled: boolean } }).value.enabled).toBe(false);
    } finally {
      rmTmp(dir);
    }
  });
});

describe("telemetry.setEnabled", () => {
  test("setEnabled(false) writes the disable marker", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-"));
    try {
      dispatchDiagnosticsRpc("telemetry.setEnabled", { enabled: false }, makeCtx(dir));
      expect(existsSync(join(dir, ".nimbus-telemetry-disabled"))).toBe(true);
    } finally {
      rmTmp(dir);
    }
  });

  test("setEnabled(true) removes the disable marker", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-"));
    try {
      writeFileSync(join(dir, ".nimbus-telemetry-disabled"), `${Date.now()}\n`);
      dispatchDiagnosticsRpc("telemetry.setEnabled", { enabled: true }, makeCtx(dir));
      expect(existsSync(join(dir, ".nimbus-telemetry-disabled"))).toBe(false);
    } finally {
      rmTmp(dir);
    }
  });

  test("rejects missing enabled param", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-"));
    try {
      expect(() => dispatchDiagnosticsRpc("telemetry.setEnabled", null, makeCtx(dir))).toThrow();
    } finally {
      rmTmp(dir);
    }
  });
});

describe("diag.getVersion", () => {
  test("returns gateway version string", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-ver-"));
    try {
      const r = await dispatchDiagnosticsRpc("diag.getVersion", null, makeCtx(dir));
      expect(r.kind).toBe("hit");
      const v = (r as { kind: "hit"; value: { version: string; uptimeMs: number } }).value;
      expect(typeof v.version).toBe("string");
      expect(v.version.length).toBeGreaterThan(0);
      expect(typeof v.uptimeMs).toBe("number");
    } finally {
      rmTmp(dir);
    }
  });
});

function makeMockRunner(opts: {
  platform: "linux" | "darwin" | "win32";
  fullyActive: boolean;
  reason: string | null;
}): SandboxRunner {
  return {
    platform: opts.platform,
    spawn: () => {
      throw new Error("buildSandboxDiagPayload should not invoke spawn");
    },
    isFullyActive: () => opts.fullyActive,
    degradedReason: () => opts.reason,
    // The diagnostics payload reports posture, not per-policy enforceability, so this fake mirrors
    // `isFullyActive` rather than modelling the real per-platform logic.
    canConfine: () => (opts.fullyActive ? null : opts.reason),
  };
}

describe("buildSandboxDiagPayload (T2 PR 1 Task 20)", () => {
  test("the real macOS runner reports per_port with its reason, never per_host", () => {
    const payload = buildSandboxDiagPayload(createDarwinSandboxRunner());
    expect(payload.platform_capabilities.network).toBe("per_port");
    expect(payload.platform_capabilities.reason).toContain("limits ports, not hosts");
    expect(payload.linux_helper).toBeNull();
    expect(payload.stale_rules_count).toBe(0);
  });

  test("returns all_or_nothing + reason for a degraded Windows runner", () => {
    const payload = buildSandboxDiagPayload(
      makeMockRunner({
        platform: "win32",
        fullyActive: false,
        reason: "Windows: per-host network filtering is degraded to all-or-nothing in T2 PR 1",
      }),
    );
    expect(payload.platform_capabilities.network).toBe("all_or_nothing");
    expect(payload.platform_capabilities.reason).toContain("Windows");
    expect(payload.linux_helper).toBeNull();
    expect(payload.stale_rules_count).toBe(0);
  });

  test("populates linux_helper={available:true,reason:null} on a fully-active Linux runner", () => {
    const payload = buildSandboxDiagPayload(
      makeMockRunner({ platform: "linux", fullyActive: true, reason: null }),
    );
    expect(payload.platform_capabilities.network).toBe("per_host");
    expect(payload.linux_helper).toEqual({ available: true, reason: null });
  });

  test("populates linux_helper={available:false,reason:...} on a degraded Linux runner", () => {
    const payload = buildSandboxDiagPayload(
      makeMockRunner({
        platform: "linux",
        fullyActive: false,
        reason: "nimbus-sandbox-helper not found at /usr/lib/nimbus/bin/nimbus-sandbox-helper",
      }),
    );
    expect(payload.platform_capabilities.network).toBe("all_or_nothing");
    expect(payload.platform_capabilities.reason).toContain("nimbus-sandbox-helper");
    expect(payload.linux_helper).toEqual({
      available: false,
      reason: "nimbus-sandbox-helper not found at /usr/lib/nimbus/bin/nimbus-sandbox-helper",
    });
  });

  test("a helper that is there and cannot start reports refusing, not all_or_nothing", () => {
    const payload = buildSandboxDiagPayload({
      ...makeMockRunner({
        platform: "linux",
        fullyActive: false,
        reason: "the network forwarder cannot start here: exit 3",
      }),
      networkRefused: () => true,
    });
    expect(payload.platform_capabilities.network).toBe("refusing");
    expect(payload.platform_capabilities.reason).toContain("cannot start");
  });

  test("reports all_or_nothing + 'sandbox runner unavailable' when no runner is wired", () => {
    const payload = buildSandboxDiagPayload(undefined);
    expect(payload.platform_capabilities.network).toBe("all_or_nothing");
    expect(payload.platform_capabilities.reason).toBe("sandbox runner unavailable");
    expect(payload.linux_helper).toBeNull();
    expect(payload.stale_rules_count).toBe(0);
  });
});

describe("DiagnosticsRpcError", () => {
  test("carries rpcCode and message", () => {
    const err = new DiagnosticsRpcError(-32602, "bad input");
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe("bad input");
    expect(err.name).toBe("DiagnosticsRpcError");
  });
});

describe("dispatchDiagnosticsRpc — dispatcher", () => {
  test("returns kind:miss for unknown method", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-miss-"));
    try {
      const r = await dispatchDiagnosticsRpc("not.a.real.method", null, makeCtx(dir));
      expect(r.kind).toBe("miss");
    } finally {
      rmTmp(dir);
    }
  });
});

describe("config.validate", () => {
  test("returns ok:false with errors when nimbus.toml missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-cfg-"));
    try {
      const r = await dispatchDiagnosticsRpc("config.validate", null, makeCtx(dir));
      expect(r.kind).toBe("hit");
      const v = (r as { kind: "hit"; value: { ok: boolean; errors: string[] } }).value;
      expect(v.ok).toBe(false);
      expect(v.errors.length).toBeGreaterThan(0);
    } finally {
      rmTmp(dir);
    }
  });

  test("returns ok:true with warning when nimbus.toml lacks schema_version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-cfg2-"));
    try {
      writeFileSync(join(dir, "nimbus.toml"), `[llm]\nremote_model = "gpt-4o"\n`);
      const r = await dispatchDiagnosticsRpc("config.validate", null, makeCtx(dir));
      expect(r.kind).toBe("hit");
      const v = (r as { kind: "hit"; value: { ok: boolean; warnings: string[] } }).value;
      expect(v.ok).toBe(true);
      expect(v.warnings.length).toBeGreaterThan(0);
    } finally {
      rmTmp(dir);
    }
  });

  test("returns ok:true with no warnings when schema_version present", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-cfg3-"));
    try {
      writeFileSync(join(dir, "nimbus.toml"), `schema_version = 1\n`);
      const r = await dispatchDiagnosticsRpc("config.validate", null, makeCtx(dir));
      expect(r.kind).toBe("hit");
      const v = (r as { kind: "hit"; value: { ok: boolean; warnings: string[] } }).value;
      expect(v.ok).toBe(true);
      expect(v.warnings).toEqual([]);
    } finally {
      rmTmp(dir);
    }
  });
});

describe("telemetry.disableMark", () => {
  test("refuses to write when dataDir is under OS temp", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-tmp-"));
    try {
      expect(() => dispatchDiagnosticsRpc("telemetry.disableMark", null, makeCtx(dir))).toThrow(
        /temporary directory/i,
      );
    } finally {
      rmTmp(dir);
    }
  });
});

describe("telemetry.preview", () => {
  test("returns disabled message when marker file exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-prev-"));
    try {
      writeFileSync(join(dir, ".nimbus-telemetry-disabled"), `${Date.now()}\n`);
      const r = await dispatchDiagnosticsRpc("telemetry.preview", null, makeCtx(dir));
      expect(r.kind).toBe("hit");
      const v = (r as { value: { disabled?: boolean; message?: string } }).value;
      expect(v.disabled).toBe(true);
      expect(typeof v.message).toBe("string");
    } finally {
      rmTmp(dir);
    }
  });

  test("returns a built telemetry preview when marker absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-prev2-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("telemetry.preview", null, ctx);
        expect(r.kind).toBe("hit");
        const v = (r as { value: Record<string, unknown> }).value;
        expect((v as { disabled?: boolean }).disabled).toBeUndefined();
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

type AgentLatencyKeys = {
  agent_invocation_latency_p50_ms?: unknown;
  agent_invocation_latency_p95_ms?: unknown;
};

describe("telemetry agent-invocation latency (both diagnostics callers)", () => {
  function recorderWith(...ms: number[]): AgentLatencyRecorder {
    const r = new AgentLatencyRecorder();
    for (const v of ms) r.record(v);
    return r;
  }

  for (const method of ["telemetry.preview", "telemetry.getStatus"] as const) {
    test(`${method} carries the injected recorder's p50/p95`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-agentlat-"));
      try {
        const { ctx, db } = makeCtxWithIndex(dir);
        try {
          const r = await dispatchDiagnosticsRpc(method, null, {
            ...ctx,
            agentLatencyRecorder: recorderWith(100, 200, 300),
          });
          const v = (r as { value: AgentLatencyKeys }).value;
          expect(v.agent_invocation_latency_p50_ms).toBe(200);
          expect(v.agent_invocation_latency_p95_ms).toBe(290);
        } finally {
          db.close();
        }
      } finally {
        rmTmp(dir);
      }
    });
  }
});

describe("telemetry.getStatus — with localIndex", () => {
  test("returns enabled:true with preview fields when marker absent and index present", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-tgs-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("telemetry.getStatus", null, ctx);
        expect(r.kind).toBe("hit");
        const v = (r as { value: { enabled: boolean } }).value;
        expect(v.enabled).toBe(true);
        expect(Object.keys(v).length).toBeGreaterThan(1);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

describe("telemetry marker path safety (symlink + non-temp dataDir)", () => {
  test("setEnabled(false) refuses to write through a symlinked marker path", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-sym-"));
    try {
      const marker = join(dir, ".nimbus-telemetry-disabled");
      const target = join(dir, "real-target.txt");
      writeFileSync(target, "x");
      try {
        symlinkSync(target, marker);
      } catch {
        // Some Windows CI runners forbid symlink creation without privilege; skip in that case.
        return;
      }
      expect(() =>
        dispatchDiagnosticsRpc("telemetry.setEnabled", { enabled: false }, makeCtx(dir)),
      ).toThrow(/symlink/i);
    } finally {
      rmTmp(dir);
    }
  });

  test("disableMark writes the marker when dataDir is NOT under the OS temp dir", () => {
    // A repo-local directory is not under os.tmpdir(), so rpcTelemetryDisableMark's body runs.
    const dir = mkdtempSync(join(pickNonTempParent(), "nimbus-diag-nontmp-"));
    try {
      const r = dispatchDiagnosticsRpc("telemetry.disableMark", null, makeCtx(dir));
      expect((r as { kind: "hit"; value: { ok: boolean } }).value.ok).toBe(true);
      expect(existsSync(join(dir, ".nimbus-telemetry-disabled"))).toBe(true);
    } finally {
      rmTmp(dir);
    }
  });

  test("disableMark resolves a non-existent dataDir to its logical path (realpath catch arm)", () => {
    // The dir does not exist on disk → resolvedPathOrLogical's realpathSync throws → falls back to
    // the logical path (the catch arm). Being not-under-temp, the under-temp guard passes; the marker
    // write then fails with ENOENT (no parent dir) — but the realpath catch + under-temp-false arms
    // have already executed by then.
    const dir = join(pickNonTempParent(), `nimbus-diag-missing-${Date.now()}`);
    expect(() => dispatchDiagnosticsRpc("telemetry.disableMark", null, makeCtx(dir))).toThrow(
      /ENOENT/,
    );
  });

  test("disableMark refuses when dataDir resolves exactly to the OS temp root", () => {
    // dir === tmpRoot → isResolvedDirUnderOsTemp returns true on the equality arm.
    expect(() => dispatchDiagnosticsRpc("telemetry.disableMark", null, makeCtx(tmpdir()))).toThrow(
      /temporary directory/i,
    );
  });
});

describe("ask.explainLast", () => {
  test("reports the empty state rather than an empty report", async () => {
    const r = await dispatchDiagnosticsRpc(
      "ask.explainLast",
      null,
      makeCtxWithRecorder(new AskExplainRecorder()),
    );
    expect(r).toEqual({ kind: "hit", value: { record: null, reason: "no_ask_since_start" } });
  });

  test("returns the most recent record", async () => {
    const rec = new AskExplainRecorder();
    rec.record(sampleRecord("why is checkout slow?"));
    const r = await dispatchDiagnosticsRpc("ask.explainLast", null, makeCtxWithRecorder(rec));
    expect((r as { value: { record: { question: string } } }).value.record.question).toBe(
      "why is checkout slow?",
    );
  });

  test("a context with no recorder at all reports the empty state, not a crash", async () => {
    const ctx = makeCtxWithRecorder(new AskExplainRecorder());
    const { askExplainRecorder: _drop, ...withoutRecorder } = ctx;
    const r = await dispatchDiagnosticsRpc("ask.explainLast", null, withoutRecorder as typeof ctx);
    expect(r).toEqual({ kind: "hit", value: { record: null, reason: "no_ask_since_start" } });
  });
});
