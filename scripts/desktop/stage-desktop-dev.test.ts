import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { adhocSignCommand } from "./stage-desktop-dev.ts";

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

test("adhocSignCommand is an ad hoc codesign with the identifier, the path last", () => {
  expect(adhocSignCommand("/stage/nimbus-gateway", "dev.nimbus.gateway")).toEqual([
    "codesign",
    "--force",
    "-s",
    "-",
    "--identifier",
    "dev.nimbus.gateway",
    "/stage/nimbus-gateway",
  ]);
});

test("on macOS the dev build re-signs both binaries right after compiling them", () => {
  const src = readFileSync(join(import.meta.dir, "stage-desktop-dev.ts"), "utf8");
  const body = src.slice(src.indexOf("export function buildDevInputs("));
  const compileCli = body.indexOf('compile("cli", cliPath);');
  const resign = body.indexOf("adhocSignCommand(");
  const vec0 = body.indexOf("copy-vec0-sidecar");
  expect(compileCli).toBeGreaterThan(0);
  expect(resign).toBeGreaterThan(compileCli);
  expect(resign).toBeLessThan(vec0);
  const block = body.slice(body.lastIndexOf("if (", resign), vec0);
  expect(block).toContain('platform === "darwin"');
  expect(block).toContain('adhocSignCommand(gatewayPath, "dev.nimbus.gateway")');
  expect(block).toContain('adhocSignCommand(cliPath, "dev.nimbus.cli")');
});
