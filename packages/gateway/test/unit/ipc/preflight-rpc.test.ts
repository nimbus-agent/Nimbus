import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PREFLIGHT_RISK_CONFIG } from "../../../src/config/preflight-risk-toml.ts";
import { CURRENT_SCHEMA_VERSION } from "../../../src/index/local-index.ts";
import { dispatchPreflightRpc, PreflightRpcError } from "../../../src/ipc/preflight-rpc.ts";
import {
  PREFLIGHT_FIXTURE_NOW_MS,
  seedPaymentServicePreflightFixture,
} from "../../fixtures/preflight/payment-service/seed.ts";
import { openSeededDbFile } from "../../helpers/migrated-db-seed.ts";

describe("preflight-rpc: deploy.preflight", () => {
  let dir: string;
  let db: Database;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-preflight-rpc-"));
    db = openSeededDbFile(join(dir, "nimbus.db"), CURRENT_SCHEMA_VERSION);
  });
  afterEach(() => {
    db.close();
    try {
      // maxRetries: 0 / retryDelay: 0 — a pinned handle must fail FAST rather than block
      // the hook's timeout budget; a leaked temp dir is the accepted trade-off (#972,
      // #973). Do NOT turn this back into a blocking retry.
      rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
    } catch {
      /* non-fatal */
    }
  });

  it("adds the advisory risk block, using [preflight.risk] when the context supplies it", async () => {
    const { config } = await seedPaymentServicePreflightFixture(db);
    const ctx = {
      db,
      loadConfig: () => new Map([[config.serviceId, config]]),
      nowMs: () => PREFLIGHT_FIXTURE_NOW_MS,
    };
    const base = await dispatchPreflightRpc(
      "deploy.preflight",
      { service: "payment-service", target_ref: "main" },
      ctx,
    );
    if (base.kind !== "hit") throw new Error("expected hit");
    expect(base.value.risk?.advisory).toBe(true);
    expect(base.value.risk?.fail_at).toBeNull();
    const failing = await dispatchPreflightRpc(
      "deploy.preflight",
      { service: "payment-service", target_ref: "main" },
      {
        ...ctx,
        loadRiskConfig: () => ({ ...DEFAULT_PREFLIGHT_RISK_CONFIG, failAt: "elevated" as const }),
      },
    );
    if (failing.kind !== "hit") throw new Error("expected hit");
    // The fixture's checks already say warn, so the opt-in never claims to have escalated it.
    expect(failing.value.verdict).toBe(base.value.verdict);
    expect(failing.value.risk?.fail_at).toBe("elevated");
    expect(failing.value.risk?.verdict_escalated).toBe(false);
  });

  it("returns a configured envelope for a fixture-seeded service", async () => {
    const { config } = await seedPaymentServicePreflightFixture(db);
    const out = await dispatchPreflightRpc(
      "deploy.preflight",
      { service: "payment-service", target_ref: "main" },
      {
        db,
        loadConfig: () => new Map([[config.serviceId, config]]),
        nowMs: () => PREFLIGHT_FIXTURE_NOW_MS,
      },
    );
    if (out.kind !== "hit") throw new Error("expected hit");
    expect(out.value.service).toBe("payment-service");
    expect(out.value.verdict).toBe("warn");
  });

  // P2-22 (was F24a's warn envelope): an unknown service is refused, so a typo'd id can neither pass
  // nor look like a risky-but-evaluated deploy. The error names the configured ids.
  it("refuses an unknown service and names the configured ids", async () => {
    const { config } = await seedPaymentServicePreflightFixture(db);
    const err: unknown = await dispatchPreflightRpc(
      "deploy.preflight",
      { service: "unknown", target_ref: "main" },
      {
        db,
        loadConfig: () => new Map([[config.serviceId, config]]),
        nowMs: () => PREFLIGHT_FIXTURE_NOW_MS,
      },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PreflightRpcError);
    expect((err as PreflightRpcError).rpcCode).toBe(-32602);
    expect((err as PreflightRpcError).message).toBe(
      'unknown service "unknown" — configured: payment-service; add [metrics.dora.unknown] or [ci.service.unknown] to nimbus.toml',
    );
  });
  it("rejects array params with -32602", async () => {
    await expect(
      dispatchPreflightRpc("deploy.preflight", [{ service: "x", target_ref: "main" }], {
        db,
        loadConfig: () => new Map(),
        nowMs: () => PREFLIGHT_FIXTURE_NOW_MS,
      }),
    ).rejects.toThrow(PreflightRpcError);
  });

  it("rejects missing service param", async () => {
    await expect(
      dispatchPreflightRpc(
        "deploy.preflight",
        { target_ref: "main" },
        {
          db,
          loadConfig: () => new Map(),
          nowMs: () => PREFLIGHT_FIXTURE_NOW_MS,
        },
      ),
    ).rejects.toThrow(/service/);
  });

  it("rejects missing target_ref param", async () => {
    await expect(
      dispatchPreflightRpc(
        "deploy.preflight",
        { service: "x" },
        {
          db,
          loadConfig: () => new Map(),
          nowMs: () => PREFLIGHT_FIXTURE_NOW_MS,
        },
      ),
    ).rejects.toThrow(/target_ref/);
  });

  it("rejects out-of-range max_findings", async () => {
    await expect(
      dispatchPreflightRpc(
        "deploy.preflight",
        { service: "x", target_ref: "main", max_findings: 100 },
        { db, loadConfig: () => new Map(), nowMs: () => PREFLIGHT_FIXTURE_NOW_MS },
      ),
    ).rejects.toThrow(/max_findings/);
    await expect(
      dispatchPreflightRpc(
        "deploy.preflight",
        { service: "x", target_ref: "main", max_findings: 0 },
        { db, loadConfig: () => new Map(), nowMs: () => PREFLIGHT_FIXTURE_NOW_MS },
      ),
    ).rejects.toThrow(/max_findings/);
  });

  it("returns miss for an unknown method", async () => {
    const out = await dispatchPreflightRpc(
      "deploy.unknown",
      {},
      { db, loadConfig: () => new Map(), nowMs: () => PREFLIGHT_FIXTURE_NOW_MS },
    );
    expect(out.kind).toBe("miss");
  });
});
