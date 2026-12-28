import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { INIT_EXIT, runInit } from "./init.ts";
import { setupInitTests } from "./testing/init.test-helpers.ts";

const fixture = setupInitTests();
const { fakeDeps } = fixture;

// ------------------------------------------- runInit: gateway never ready
//
// The whole point of this block. A gateway that never came up indexed nothing,
// so `init` must say so and exit non-zero — printing the generic `Next:` block
// and exiting 0 is what made #925 and #928 invisible for as long as they were.

test("a gateway that never became ready is a FAILURE, not a degraded success", async () => {
  const { deps, rec } = fakeDeps({ startGateway: async () => false });
  await runInit([], deps);
  expect(process.exitCode).toBe(INIT_EXIT.gatewayUnavailable);
  expect(process.exitCode).not.toBe(0);
  expect(rec.synced).toBe(0);
});

test("the gateway-never-ready failure names the failure and never prints a next step", async () => {
  const { deps, rec } = fakeDeps({ startGateway: async () => false });
  await runInit([], deps);
  const err = rec.err.join("\n");
  // What actually failed, in the failure stream.
  expect(err).toContain("Gateway never became ready");
  expect(err).toContain("nothing was indexed");
  // What to do next.
  expect(err).toContain("nimbus doctor");
  expect(err).toContain("nimbus start");
  // The lie this test exists to prevent: a "Next:"/"Try it:" block implying the
  // command did its job.
  const all = [...rec.out, ...rec.err].join("\n");
  expect(all).not.toContain("Try it:");
  expect(all).not.toContain("nimbus why <file>:<line>");
});

test("the gateway-never-ready failure inlines the tail of the gateway log", async () => {
  const logPath = join(fixture.dir, "data", "logs", "gateway-2026-07-29.log");
  const { deps, rec } = fakeDeps({
    startGateway: async () => false,
    gatewayLogTail: () => ({
      path: logPath,
      lines: ["initializing platform services", "fatal: PlatformInitError: Vault operation failed"],
    }),
  });
  await runInit([], deps);
  const err = rec.err.join("\n");
  // A path the user has to go read is exactly why this went unnoticed: inline it.
  expect(err).toContain(logPath);
  expect(err).toContain("fatal: PlatformInitError: Vault operation failed");
});

test("the gateway-never-ready failure never claims log lines it does not have", async () => {
  const { deps, rec } = fakeDeps({ startGateway: async () => false, gatewayLogTail: () => null });
  await runInit([], deps);
  expect(process.exitCode).toBe(INIT_EXIT.gatewayUnavailable);
  const err = rec.err.join("\n");
  expect(err).toContain("no Gateway log");
  expect(err).not.toContain("  | ");
});

// -------------------------------------- runInit: partial vs total failure

test("a sync failure is reported as a failure, distinct from a dead gateway", async () => {
  const { deps, rec } = fakeDeps({
    syncFilesystem: async () => {
      throw new Error("connector unavailable");
    },
  });
  await runInit([], deps);
  expect(process.exitCode).toBe(INIT_EXIT.notIndexed);
  expect(INIT_EXIT.notIndexed).not.toBe(INIT_EXIT.gatewayUnavailable);
  const err = rec.err.join("\n");
  expect(err).toContain("indexing did not complete");
  expect(err).toContain("connector unavailable");
  expect([...rec.out, ...rec.err].join("\n")).not.toContain("Try it:");
});

test("indexing that found no symbol is still a SUCCESS, with an honest note", async () => {
  // Gateway fine, sync fine, index simply has nothing worth suggesting yet.
  // That is a partial success and must stay distinguishable from a failure.
  const { deps, rec } = fakeDeps({ demoSymbol: async () => null });
  await runInit([], deps);
  expect(process.exitCode ?? 0).toBe(INIT_EXIT.ok);
  expect(rec.synced).toBe(1);
  const out = rec.out.join("\n");
  expect(out).toContain("no symbol to suggest yet");
  expect(out).toContain("nimbus why <file>:<line>");
  expect(out).not.toContain("nimbus why src/");
});

test("a demo-symbol lookup that throws does not fail a repository that DID index", async () => {
  const { deps, rec } = fakeDeps({
    demoSymbol: async () => {
      throw new Error("index.demoSymbol unavailable");
    },
  });
  await runInit([], deps);
  expect(process.exitCode ?? 0).toBe(INIT_EXIT.ok);
  expect(rec.synced).toBe(1);
  expect(rec.out.join("\n")).toContain("nimbus why <file>:<line>");
});

test("a running gateway that must be restarted did not index either — non-zero", async () => {
  const { deps, rec } = fakeDeps({ gatewayRunning: async () => true });
  await runInit([], deps);
  expect(process.exitCode).toBe(INIT_EXIT.notIndexed);
  expect(rec.err.join("\n")).toContain("not indexed");
  expect([...rec.out, ...rec.err].join("\n")).not.toContain("Try it:");
});

// ------------------------------------------------------------------ --help

test("--help documents every exit code and does no work", async () => {
  const { deps, rec } = fakeDeps();
  await runInit(["--help"], deps);
  const out = rec.out.join("\n");
  for (const code of ["0", "1", "2", "3"]) {
    expect(out).toContain(`  ${code}  `);
  }
  expect(out).toContain("Exit codes:");
  expect(out).toContain("--no-sync");
  expect(out).toContain("[--role <role>]");
  expect(out).toContain("usage error (an invalid --role)");
  // Help must not start a gateway or write config.
  expect(rec.started).toBe(0);
  expect(rec.synced).toBe(0);
  expect(existsSync(join(fixture.configDir, "nimbus.toml"))).toBe(false);
  expect(process.exitCode ?? 0).toBe(0);
});

test("-h is the same help", async () => {
  const { deps, rec } = fakeDeps();
  await runInit(["-h"], deps);
  expect(rec.out.join("\n")).toContain("Exit codes:");
  expect(rec.started).toBe(0);
});

test("a thrown non-Error still reaches the failure report", async () => {
  // Rejections cross an IPC boundary, so they are not guaranteed to be Errors.
  const { deps, rec } = fakeDeps({
    syncFilesystem: async () => {
      throw "filesystem connector exploded";
    },
  });
  await runInit([], deps);
  expect(process.exitCode).toBe(INIT_EXIT.notIndexed);
  expect(rec.err.join("\n")).toContain("filesystem connector exploded");
});

afterEach(() => {
  // Bun leaks process.exitCode across test files unless it is reset explicitly.
  process.exitCode = 0;
});
