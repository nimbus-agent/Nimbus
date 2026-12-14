// The Task 3.0 probe as a manual check (Task 3.2): the real Trivy binary through the real sandbox
// runner, offline, on a tiny fixture, reading an EXISTING database cache read-only. Skipped unless
// both variables are set, e.g. in WSL with the sandbox helper built:
//   NIMBUS_TRIVY_BIN=/path/to/trivy NIMBUS_TRIVY_CACHE=/path/to/cache (holding db/) \
//   NIMBUS_SANDBOX_HELPER_PATH=... bun test packages/gateway/src/connectors/lazy-mesh/trivy-runner.real-binary.test.ts
// It never downloads (offline), so it appends no egress row.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTrivyConfig } from "../../config/trivy-toml.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { createSandboxRunner } from "../../platform/sandbox/sandbox-runner.ts";
import { ensureFullSqlite } from "../../platform/sqlite-runtime.ts";
import { createTrivyRunner } from "./trivy-runner.ts";

const BIN = process.env["NIMBUS_TRIVY_BIN"];
const CACHE = process.env["NIMBUS_TRIVY_CACHE"];

const LOCK = {
  name: "fixture",
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": { name: "fixture", dependencies: { lodash: "4.17.15" } },
    "node_modules/lodash": {
      version: "4.17.15",
      resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.15.tgz",
    },
  },
};
const TF = 'resource "aws_s3_bucket" "probe" {\n  bucket = "probe"\n  acl    = "public-read"\n}\n';

type Report = { Results?: Array<{ Vulnerabilities?: unknown[]; Misconfigurations?: unknown[] }> };

describe("the real Trivy binary through the real sandbox (NIMBUS_TRIVY_BIN)", () => {
  test.skipIf(BIN === undefined || CACHE === undefined)(
    "an offline scan reports the lodash vulnerability and the Terraform misconfiguration",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "nimbus-trivy-real-"));
      try {
        const repo = join(root, "fixture");
        mkdirSync(join(repo, "infra"), { recursive: true });
        writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fixture" }));
        writeFileSync(join(repo, "package-lock.json"), JSON.stringify(LOCK));
        writeFileSync(join(repo, "infra", "main.tf"), TF);
        mkdirSync(join(root, "sandbox"));
        ensureFullSqlite();
        const db = new Database(":memory:");
        runIndexedSchemaMigrations(db, 71);
        const runner = createTrivyRunner({
          db,
          sandbox: await createSandboxRunner(),
          paths: { sandboxDir: join(root, "sandbox") },
          config: () => ({
            ...defaultTrivyConfig(),
            enabled: true,
            offline: true,
            binary: BIN,
            timeoutSeconds: 120,
          }),
          cacheRoot: CACHE as string,
        });
        expect((await runner.updateDatabase()).outcome).toBe("not_due");
        const r = await runner.scan(repo);
        if (!r.ok) throw new Error(r.reason);
        const results = (r.report as Report).Results ?? [];
        expect(results.some((x) => (x.Vulnerabilities?.length ?? 0) > 0)).toBe(true);
        expect(results.some((x) => (x.Misconfigurations?.length ?? 0) > 0)).toBe(true);
        expect(existsSync(join(CACHE as string, "policy"))).toBe(false);
        expect(db.query("SELECT COUNT(*) AS n FROM egress_ledger").get()).toEqual({ n: 0 });
        await runner.killAll();
        db.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
