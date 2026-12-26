// Phase 8 S5c: the mesh hands the dispatcher's IaC host the Infracost reader and the per-approval
// estimator, and its teardown kills live Infracost children (they live outside every slot and
// outside the IaC runner). A sibling of the size-baselined `mesh.test.ts`.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PlatformPaths } from "../../platform/paths.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { InfracostResult } from "../iac-infracost-parse.ts";
import type { LazyConnectorMeshOptions } from "./mesh/ctor-args.ts";
import { LazyConnectorMesh } from "./mesh.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function meshIn(options?: LazyConnectorMeshOptions): LazyConnectorMesh {
  const root = mkdtempSync(join(tmpdir(), "nimbus-mesh-infracost-"));
  roots.push(root);
  const paths: PlatformPaths = {
    runtimeDir: join(root, "data"),
    baseConfigDir: join(root, "config"),
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: join(root, "config"),
    dataDir: join(root, "data"),
    logDir: join(root, "log"),
    socketPath: join(root, "sock"),
    extensionsDir: join(root, "ext"),
    tempDir: join(root, "tmp"),
    sandboxDir: join(root, "cache", "sandbox"),
  };
  return new LazyConnectorMesh(paths, createMockVault(), options);
}

test("iacHost carries the Infracost reader and reads the estimator per call", async () => {
  let estimator: "history" | "infracost" = "history";
  const seen: string[] = [];
  const mesh = meshIn({
    iacInfracost: {
      run: async (json: string): Promise<InfracostResult> => {
        seen.push(json);
        return { kind: "estimate", text: "monthly $1.00" };
      },
      killAll: async () => undefined,
    },
    iacCostEstimator: () => estimator,
  });
  const host = mesh.iacHost();
  expect(host.costEstimator?.()).toBe("history");
  estimator = "infracost";
  expect(host.costEstimator?.()).toBe("infracost");
  expect(await host.infracost?.("{}")).toEqual({ kind: "estimate", text: "monthly $1.00" });
  expect(seen).toEqual(["{}"]);
  await mesh.disconnect();
});

test("disconnect kills live Infracost children and waits for their cleanup", async () => {
  let kills = 0;
  let cleaned = false;
  const mesh = meshIn({
    iacInfracost: {
      run: async () => ({ kind: "unavailable", reason: "x" }),
      killAll: async () => {
        kills += 1;
        await new Promise((r) => setTimeout(r, 20));
        cleaned = true;
      },
    },
  });
  await mesh.disconnect();
  expect(kills).toBe(1);
  expect(cleaned).toBe(true);
});

test("without the options the host has no Infracost reader", async () => {
  const mesh = meshIn();
  expect(mesh.iacHost().infracost).toBeUndefined();
  expect(mesh.iacHost().costEstimator).toBeUndefined();
  await mesh.disconnect();
});
