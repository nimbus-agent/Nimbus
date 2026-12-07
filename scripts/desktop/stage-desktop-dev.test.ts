import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `desktop:stage -- --dev` compiles the gateway with `bun build --compile`, which embeds the
 * pre-bundled workers from `packages/gateway/dist/workers` without rebuilding them. The workers must
 * be rebuilt first, or a worker edit is missing from the staged gateway. Building for real is too
 * slow for a unit test, so this reads the order of the steps in `buildDevInputs`.
 */
test("the dev build rebuilds the workers before it compiles the gateway", () => {
  const src = readFileSync(join(import.meta.dir, "stage-desktop-dev.ts"), "utf8");
  const body = src.slice(src.indexOf("export function buildDevInputs("));
  const workers = body.indexOf('run([process.execPath, "run", "build:workers"]);');
  const gateway = body.indexOf('compile("gateway", gatewayPath);');
  expect(workers).toBeGreaterThan(0);
  expect(gateway).toBeGreaterThan(0);
  expect(workers).toBeLessThan(gateway);
});
