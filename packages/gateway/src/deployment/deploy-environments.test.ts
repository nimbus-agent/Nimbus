import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedDbFile } from "../../test/helpers/migrated-db-seed.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../index/local-index.ts";
import { startReadOnlyHttpServer } from "../ipc/http-server.ts";
import { tryDispatchDeploymentRpc } from "../ipc/server/dispatchers.ts";
import { makeCtx, setupDispatchersTests } from "../ipc/server/testing/dispatchers.test-helpers.ts";

const { trackedDb } = setupDispatchersTests();

const CONFIG = [
  "[ci.service.billing]",
  'repos = ["github:acme/billing"]',
  'deploy_environments = ["production"]',
  "",
  "[ci.service.search]",
  'repos = ["github:acme/search"]',
  "",
].join("\n");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-deploy-envs-"));
  writeFileSync(join(dir, "nimbus.toml"), CONFIG);
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows can keep the database file open a moment longer.
  }
});

function body(service: string, environment: string): Record<string, unknown> {
  return {
    service,
    provider: "github-actions",
    environment,
    sha: "abcdef1",
    ref: "main",
    status: "success",
    started_at_ms: Date.now() - 1000,
  };
}

// `billing` names its own environment; a service that names none keeps "prod".
const CASES: ReadonlyArray<readonly [string, string, boolean]> = [
  ["billing", "production", true],
  ["billing", "prod", false],
  ["search", "prod", true],
  ["search", "production", false],
];

describe("dora_eligible follows the service's deploy_environments", () => {
  test.each([...CASES, ["unlisted", "prod", true] as const])(
    "over IPC: %s to %s -> %p",
    async (service, environment, eligible) => {
      const { ctx } = makeCtx({ localIndex: new LocalIndex(trackedDb()), configDir: dir });
      const out = await tryDispatchDeploymentRpc(
        ctx,
        "deployment.annotate",
        body(service, environment),
      );
      expect(out).toMatchObject({ dora_eligible: eligible });
    },
  );

  test("over IPC: a malformed config falls back to prod and the annotation still lands", async () => {
    writeFileSync(join(dir, "nimbus.toml"), "[ci.service.billing]\ndeploy_environments = []\n");
    const { ctx } = makeCtx({ localIndex: new LocalIndex(trackedDb()), configDir: dir });
    const out = await tryDispatchDeploymentRpc(ctx, "deployment.annotate", body("billing", "prod"));
    expect(out).toMatchObject({ dora_eligible: true, is_new: true });
  });

  test("over HTTP: each service is judged by its own environments", async () => {
    const dbPath = join(dir, "nimbus.db");
    seedDbFile(dbPath, CURRENT_SCHEMA_VERSION);
    const server = startReadOnlyHttpServer(dbPath, 0, {
      configDir: dir,
      resolveDeploymentToken: async () => "test-token",
    });
    try {
      for (const [service, environment, eligible] of CASES) {
        const res = await fetch(`http://127.0.0.1:${server.port}/v1/deployments`, {
          method: "POST",
          headers: { authorization: "Bearer test-token", "content-type": "application/json" },
          body: JSON.stringify(body(service, environment)),
        });
        expect(await res.json()).toMatchObject({ service, dora_eligible: eligible });
      }
    } finally {
      server.stop();
    }
  });
});
