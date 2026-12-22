import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyInitPlan, INIT_EXIT, initPlan, nextStepLines, runInit } from "./init.ts";
import { setupInitTests, withCiTrue, withCiUnset } from "./testing/init.test-helpers.ts";

const fixture = setupInitTests();
const { fakeDeps } = fixture;

// ---------------------------------------------------------------- initPlan

test("plans an add when the cwd is a git repo not yet configured", () => {
  expect(initPlan({ cwd: fixture.repo, configDir: fixture.configDir }).kind).toBe("add-root");
});

test("plans no-repo when the cwd is not a git repository", () => {
  expect(initPlan({ cwd: fixture.dir, configDir: fixture.configDir }).kind).toBe("no-repo");
});

test("reports already-configured on a second run", () => {
  const opts = { cwd: fixture.repo, configDir: fixture.configDir };
  applyInitPlan(initPlan(opts), opts);
  expect(initPlan(opts).kind).toBe("already-configured");
});

test("applyInitPlan writes nothing for a plan that is not an add", () => {
  // `init` reaches applyInitPlan only on an add today, so the guard is the one thing between a
  // future caller and a duplicate [[filesystem.roots]] entry (or a root named "undefined").
  const opts = { cwd: fixture.repo, configDir: fixture.configDir };
  applyInitPlan({ kind: "already-configured", repoRoot: fixture.repo }, opts);
  applyInitPlan({ kind: "no-repo" }, opts);
  expect(existsSync(join(fixture.configDir, "nimbus.toml"))).toBe(false);
});

test("applyInitPlan writes the root with code indexing enabled", () => {
  const opts = { cwd: fixture.repo, configDir: fixture.configDir };
  applyInitPlan(initPlan(opts), opts);
  const written = readFileSync(join(fixture.configDir, "nimbus.toml"), "utf8");
  expect(written).toContain("[[filesystem.roots]]");
  expect(written).toContain("code_index = true");
});

// ----------------------------------------------------------- nextStepLines

test("prints a real file:line when the index yielded a symbol", () => {
  const lines = nextStepLines({ file: "src/auth.ts", line: 42, name: "verifyToken" }, true);
  expect(lines.join("\n")).toContain("nimbus why src/auth.ts:42");
  expect(lines.join("\n")).toContain("verifyToken");
});

test("falls back to a generic next step when there is no symbol", () => {
  const text = nextStepLines(null, true).join("\n");
  expect(text).toContain("nimbus why <file>:<line>");
  // The plan's hard rule: never promise a concrete location we cannot produce.
  expect(text).not.toContain("nimbus why src/");
});

test("names `nimbus start` first when nothing has started the gateway", () => {
  // The defect this pins, reproduced on a clean Windows sandbox against v2.18.1:
  // `nimbus init --no-sync` exited 0 and printed exactly these two commands, and BOTH then
  // failed with "Gateway is not running". A first run that ends by naming commands which
  // cannot work is worse than one that ends silently.
  const lines = nextStepLines(null, false);
  expect(lines.join("\n")).toContain("nimbus start");
  // Order is the whole point: start has to come before the commands that need it.
  expect(lines.indexOf("  nimbus start")).toBeLessThan(
    lines.indexOf("  nimbus connector sync filesystem"),
  );
});

test("does NOT name `nimbus start` when the gateway is already up", () => {
  // Without this, the fix above could be satisfied by always printing `nimbus start`, which
  // would tell someone who just indexed through a live gateway to start one they already have.
  expect(nextStepLines(null, true).join("\n")).not.toContain("nimbus start");
});

test("next steps name connector detect after nimbus start", () => {
  const lines = nextStepLines(null, false);
  expect(lines.indexOf("  nimbus connector detect")).toBeGreaterThan(
    lines.indexOf("  nimbus start"),
  );
});

test("nextStepLines names `nimbus wow` last when the gateway is running (generic block)", () => {
  const lines = nextStepLines(null, true);
  expect(lines[lines.length - 1]).toBe("  nimbus wow");
});

test("nextStepLines names `nimbus wow` last when the gateway is running (concrete block)", () => {
  const lines = nextStepLines({ file: "src/auth.ts", line: 42, name: "verifyToken" }, true);
  expect(lines[lines.length - 1]).toBe("  nimbus wow");
});

test("nextStepLines omits `nimbus wow` when nothing is indexed (--no-sync)", () => {
  expect(nextStepLines(null, false).join("\n")).not.toContain("nimbus wow");
});

test("nextStepLines omits `nimbus wow` from the concrete block too when no gateway is up", () => {
  // The concrete block has its own copy of the gateway guard; the generic-block test above
  // cannot see it.
  expect(nextStepLines({ file: "src/auth.ts", line: 42, name: "verifyToken" }, false)).toEqual([
    "",
    "Try it:",
    "  nimbus why src/auth.ts:42   # verifyToken",
  ]);
});

test("full happy path: adds the root, starts the gateway, syncs, prints a real location", async () => {
  const { deps, rec } = fakeDeps();
  await runInit([], deps);
  expect(process.exitCode ?? 0).toBe(0);
  expect(rec.started).toBe(1);
  expect(rec.synced).toBe(1);
  expect(rec.out.join("\n")).toContain("nimbus why src/auth.ts:42");
});

test("after a successful index, init offers local-auth reuse with the TTY flag", async () => {
  // The offer gate reads `CI` — without clearing it here this test only proves the offer fires
  // on a developer machine that happens not to have CI set, and silently passes vacuously (or
  // fails) depending on the runner. Isolate it exactly like the "CI=true skips" test below, just
  // inverted.
  await withCiUnset(async () => {
    const { deps, rec } = fakeDeps({ interactive: true });
    await runInit([], deps);
    expect(rec.offered).toEqual([true]);
  });
});

test("--no-detect skips the offer", async () => {
  const { deps, rec } = fakeDeps();
  await runInit(["--no-detect"], deps);
  expect(rec.offered).toEqual([]);
});

test("CI=true skips the offer — init must not spawn three CLIs in a pipeline", async () => {
  await withCiTrue(async () => {
    const { deps, rec } = fakeDeps();
    await runInit([], deps);
    expect(rec.offered).toEqual([]);
  });
});

test("--no-sync starts no gateway, so it runs no detection", async () => {
  const { deps, rec } = fakeDeps();
  await runInit(["--no-sync"], deps);
  expect(rec.offered).toEqual([]);
});

test("a failing offer does not fail init", async () => {
  // Same ambient-CI isolation as above: the offer must actually run for this test to exercise
  // its failure path at all.
  await withCiUnset(async () => {
    const { deps, rec } = fakeDeps({
      offerLocalAuth: async () => {
        throw new Error("gateway went away");
      },
    });
    await runInit([], deps);
    expect(process.exitCode).toBe(0);
    expect(rec.err.join("\n")).toContain("Could not check for existing logins: gateway went away");
  });
});

test("--no-sync writes config and stops without touching the gateway", async () => {
  const { deps, rec } = fakeDeps();
  await runInit(["--no-sync"], deps);
  expect(rec.started).toBe(0);
  expect(rec.synced).toBe(0);
  expect(rec.out.join("\n")).toContain("nimbus connector sync filesystem");
});

test("outside a git repository: starts the gateway, writes no root, exits 0 with neutral connectors", async () => {
  const { deps, rec } = fakeDeps({ cwd: fixture.dir });
  await withCiUnset(() => runInit([], deps));
  expect(process.exitCode).toBe(0);
  expect(rec.started).toBe(1);
  expect(rec.synced).toBe(0);
  expect(existsSync(join(fixture.configDir, "nimbus.toml"))).toBe(false);
  const out = rec.out.join("\n");
  expect(out).toContain("No git repository here, so nothing was indexed from this folder.");
  expect(out).toContain("Connectors for getting started:");
  expect(rec.offered).toEqual([]);
  expect(rec.confirmedTour).toBe(0);
});

test("--demo: refuses before doing anything — no gateway spawn, no config write, no wizard", async () => {
  const { deps, rec } = fakeDeps({ inDemoRoot: true });
  await runInit([], deps);
  expect(process.exitCode).toBe(INIT_EXIT.usage);
  expect(rec.err.join("\n")).toBe(
    "The demo root is set up by `nimbus demo`, not `init` — run `nimbus demo` to seed the synthetic org, or run `nimbus init` without --demo for your real install.",
  );
  // None of init's deps ran: no gateway spawn, no sync, and (since applyInitPlan/appendFilesystemRoot
  // is never reached) no nimbus.toml write either.
  expect(rec.started).toBe(0);
  expect(rec.synced).toBe(0);
  expect(existsSync(join(fixture.configDir, "nimbus.toml"))).toBe(false);
});

test("--demo: even --no-sync and --help-shaped args still refuse (the check is unconditional)", async () => {
  const { deps, rec } = fakeDeps({ inDemoRoot: true });
  await runInit(["--no-sync"], deps);
  expect(process.exitCode).toBe(INIT_EXIT.usage);
  expect(rec.started).toBe(0);
  expect(rec.synced).toBe(0);
  expect(existsSync(join(fixture.configDir, "nimbus.toml"))).toBe(false);
});

test("a gateway already running when a NEW root is added is told to restart, not killed", async () => {
  // The daemon loads [[filesystem.roots]] at startup (platform/assemble.ts), so
  // syncing now would index nothing and the demo line would be a lie. Killing
  // the user's running daemon from `init` is not ours to do either.
  const { deps, rec } = fakeDeps({ gatewayRunning: async () => true });
  await runInit([], deps);
  expect(rec.synced).toBe(0);
  expect(rec.started).toBe(0);
  const text = rec.out.join("\n");
  expect(text).toContain("nimbus stop");
  expect(text).toContain("nimbus start");
});

test("an already-configured root syncs against the running gateway", async () => {
  const opts = { cwd: fixture.repo, configDir: fixture.configDir };
  applyInitPlan(initPlan(opts), opts);
  const { deps, rec } = fakeDeps({ gatewayRunning: async () => true });
  await runInit([], deps);
  expect(rec.started).toBe(0);
  expect(rec.synced).toBe(1);
  expect(rec.out.join("\n")).toContain("nimbus why src/auth.ts:42");
});

afterEach(() => {
  // Bun leaks process.exitCode across test files unless it is reset explicitly.
  process.exitCode = 0;
});
