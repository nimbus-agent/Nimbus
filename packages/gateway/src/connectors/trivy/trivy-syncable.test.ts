import { describe, expect, test } from "bun:test";
import { defaultTrivyConfig } from "../../config/trivy-toml.ts";
import { preflightRefusal } from "../../sync/scheduler.ts";
import type { SyncContext } from "../../sync/types.ts";
import { createTrivySyncable, TRIVY_DEFAULT_INTERVAL_MS } from "./trivy-syncable.ts";

function build(binary: string | undefined, confine: string | null = null) {
  return createTrivySyncable({
    config: () => ({ ...defaultTrivyConfig(), enabled: true }),
    cacheDir: "/nowhere/trivy-cache",
    sandbox: { canConfine: () => confine },
    resolveBinary: () => binary,
  });
}

describe("createTrivySyncable", () => {
  test("identity: service trivy, a 24 h default interval", () => {
    const s = build("/opt/trivy");
    expect(s.serviceId).toBe("trivy");
    expect(s.defaultIntervalMs).toBe(24 * 60 * 60 * 1000);
    expect(TRIVY_DEFAULT_INTERVAL_MS).toBe(s.defaultIntervalMs);
  });

  test("the scheduler's preflightRefusal carries the readiness reason", () => {
    expect(preflightRefusal(build(undefined))).toContain("Trivy is not installed");
    expect(preflightRefusal(build("/opt/trivy", "no bwrap"))).toBe(
      "the sandbox cannot confine Trivy on this machine: no bwrap",
    );
    expect(preflightRefusal(build("/opt/trivy"))).toBeNull();
  });

  test("sync() is the no-op result until Task 3.3, through the rate limiter", async () => {
    const acquired: string[] = [];
    const ctx = {
      rateLimiter: {
        acquire: (id: string) => {
          acquired.push(id);
          return Promise.resolve();
        },
      },
    } as unknown as SyncContext;
    const r = await build("/opt/trivy").sync(ctx, "c0");
    expect(acquired).toEqual(["trivy"]);
    expect(r.cursor).toBe("c0");
    expect(r.itemsUpserted).toBe(0);
    expect(r.itemsDeleted).toBe(0);
    expect(r.hasMore).toBe(false);
  });
});
