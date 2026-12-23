import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { defaultTrivyConfig } from "../../config/trivy-toml.ts";
import { preflightRefusal } from "../../sync/scheduler.ts";
import type { SyncContext } from "../../sync/types.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { EMPTY_NIMBUS_VAULT, syncTestContext } from "../connector-sync-test-helpers.ts";
import { fakeRunner, itemRows, workspace } from "./trivy-pass.test-helpers.ts";
import { decodeTrivyRepoReads } from "./trivy-read-repos.ts";
import { trivyFixtureReport } from "./trivy-report.test-helpers.ts";
import { createTrivySyncable, TRIVY_DEFAULT_INTERVAL_MS } from "./trivy-syncable.ts";

function build(binary: string | undefined, confine: string | null = null, runner = fakeRunner()) {
  return createTrivySyncable({
    config: () => ({ ...defaultTrivyConfig(), enabled: true }),
    cacheDir: "/nowhere/trivy-cache",
    sandbox: { canConfine: () => confine },
    resolveBinary: () => binary,
    runner,
    roots: () => ({ toml: [], registered: [] }),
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

  test("sync() takes the rate limiter, then runs a pass (no roots: an empty pass, the database still updated)", async () => {
    const acquired: string[] = [];
    const runner = fakeRunner();
    let updated = 0;
    const real = runner.exclusive;
    runner.exclusive = (fn) =>
      real((s) => {
        updated += 1;
        return fn(s);
      });
    const ctx = {
      rateLimiter: {
        acquire: (id: string) => {
          acquired.push(id);
          return Promise.resolve();
        },
      },
      writeBatch: <T>(fn: () => T): T => fn(),
      replaceItemSet: () => 0,
      logger: { warn: () => undefined },
    } as unknown as SyncContext;
    const r = await build("/opt/trivy", null, runner).sync(ctx, "c0");
    expect(acquired).toEqual(["trivy"]);
    expect(updated).toBe(1);
    expect(decodeTrivyRepoReads(r.cursor).every((x) => x.whole)).toBe(true);
    expect(r.itemsUpserted).toBe(0);
    expect(r.itemsDeleted).toBe(0);
    expect(r.hasMore).toBe(false);
  });

  // remoteUrlOf runs git under GIT_CEILING_DIRECTORIES = the repo's parent, so a checkout that happens to
  // enclose the temp dir cannot answer for this empty .git (repo-remote.test.ts proves it against an
  // outer repository with an origin).
  test("by default the remote comes from git (an empty .git: no URN, whatever encloses the temp dir)", async () => {
    const w = workspace();
    try {
      const repo = w.repo("plain");
      const runner = fakeRunner();
      runner.scripts.set(repo, { ok: true, report: trivyFixtureReport() });
      const db = openMemoryIndexDatabase();
      const s = createTrivySyncable({
        config: () => ({ ...defaultTrivyConfig(), enabled: true }),
        cacheDir: join(w.base, "cache"),
        sandbox: { canConfine: () => null },
        runner,
        roots: () => ({ toml: [w.root(w.ws)], registered: [] }),
      });
      await s.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "trivy"), null);
      const metas = itemRows(db).map((x) => JSON.parse(x.metadata) as { repo_urn: unknown });
      expect(metas.length).toBeGreaterThan(0);
      expect(metas.every((m) => m.repo_urn === null)).toBe(true);
      db.close();
    } finally {
      w.cleanup();
    }
  });
});
