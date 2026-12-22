import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runInit } from "./init.ts";
import { setupInitTests, withCiTrue, withCiUnset } from "./testing/init.test-helpers.ts";

const fixture = setupInitTests();
const { fakeDeps } = fixture;

afterEach(() => {
  // Bun leaks process.exitCode across test files unless it is reset explicitly.
  process.exitCode = 0;
});

// ------------------------------------------------------- role packs P5: "What do you do?"

test("outside a repo with --no-sync: starts nothing, asks nothing, exits 0", async () => {
  const { deps, rec } = fakeDeps({ cwd: fixture.dir });
  await runInit(["--no-sync"], deps);
  expect(process.exitCode).toBe(0);
  expect(rec.started).toBe(0);
  expect(rec.roleCalls).toEqual([]);
  expect(rec.out.join("\n")).toContain("nimbus start");
});

test("outside a repo, a gateway that never comes up: exit 2, no role step", async () => {
  const { deps, rec } = fakeDeps({ cwd: fixture.dir, startGateway: async () => false });
  await runInit([], deps);
  expect(process.exitCode).toBe(2);
  expect(rec.roleCalls).toEqual([]);
  // Nothing was written outside a repository, so the failure must not claim a config edit.
  expect(rec.err.join("\n")).not.toContain("nimbus.toml edit above is done");
});

test("in a repo, non-interactive, no --role: exactly today's flow — the role step never runs", async () => {
  const { deps, rec } = fakeDeps();
  await withCiUnset(() => runInit([], deps));
  expect(rec.roleCalls).toEqual([]);
  expect(rec.offered).toEqual([false]);
  expect(rec.out).toEqual([
    `Added ${fixture.repo} to nimbus.toml (code indexing on).`,
    "",
    "Starting the gateway...",
    "Indexing this repository...",
    "",
    "Try it:",
    "  nimbus why src/auth.ts:42   # verifyToken",
    "  nimbus wow",
  ]);
  expect(process.exitCode).toBe(0);
});

test("in a repo, interactive, Engineering: today's adoption and tour offers, no pack calls", async () => {
  const { deps, rec } = fakeDeps({ interactive: true, roleAnswer: "engineering" });
  await withCiUnset(() => runInit([], deps));
  expect(rec.roleCalls).toEqual(["pack.list"]);
  expect(rec.order).toEqual(["pack.list", "offerLocalAuth", "confirmTour"]);
  expect(rec.installed).toEqual([]);
});

test("in a repo, interactive, Product: role step after indexing, no adoption offer, tour still offered", async () => {
  const { deps, rec } = fakeDeps({ interactive: true, roleAnswer: "pack:pm" });
  await withCiUnset(() => runInit([], deps));
  expect(rec.synced).toBe(1);
  expect(rec.installed).toEqual(["pm"]);
  expect(rec.offered).toEqual([]);
  expect(rec.order).toEqual([
    "pack.list",
    "installPack",
    "pack.list",
    "catalog.list",
    "connector.listStatus",
    "confirmTour",
  ]);
  expect(process.exitCode).toBe(0);
});

test("CI=true on a TTY inside a repo keeps today's flow: no question", async () => {
  const { deps, rec } = fakeDeps({ interactive: true });
  await withCiTrue(() => runInit([], deps));
  expect(rec.roleCalls).toEqual([]);
});

test("--role bogus in a repo: indexes, then reports the unknown role and exits 1", async () => {
  const { deps, rec } = fakeDeps();
  await withCiUnset(() => runInit(["--role", "bogus"], deps));
  expect(rec.synced).toBe(1);
  expect(process.exitCode).toBe(1);
  const err = rec.err.join("\n");
  expect(err).toContain(
    'unknown --role "bogus". Use one of: pm, product, engineering, design, other.',
  );
  expect(err).toContain("The repository was indexed.");
});

test("--role with a malformed value is a usage error before anything runs", async () => {
  const { deps, rec } = fakeDeps();
  await runInit(["--role", "Bad!"], deps);
  expect(process.exitCode).toBe(1);
  expect(rec.started).toBe(0);
  expect(rec.synced).toBe(0);
  expect(existsSync(join(fixture.configDir, "nimbus.toml"))).toBe(false);
});

test("--demo still refuses before --role is even parsed", async () => {
  const { deps, rec } = fakeDeps({ inDemoRoot: true });
  await runInit(["--role", "Bad!"], deps);
  expect(rec.err.join("\n")).toContain("nimbus demo");
  expect(rec.started).toBe(0);
});

test("--role product on a non-interactive shell outside a repo prints the install step, installs nothing", async () => {
  const { deps, rec } = fakeDeps({ cwd: fixture.dir });
  await withCiUnset(() => runInit(["--role", "product"], deps));
  expect(rec.installed).toEqual([]);
  expect(rec.out).toContain("Next: nimbus pack install pm");
  expect(process.exitCode).toBe(0);
});

test("Engineering outside a repo points at indexing code and offers the logins", async () => {
  const { deps, rec } = fakeDeps({
    cwd: fixture.dir,
    interactive: true,
    roleAnswer: "engineering",
  });
  await withCiUnset(() => runInit([], deps));
  expect(rec.out).toContain("No git repository here; run nimbus init inside one to index code.");
  expect(rec.offered).toEqual([true]);
  expect(rec.confirmedTour).toBe(0);
});

test("restart-required and index-failed never run the role step", async () => {
  const restart = fakeDeps({ gatewayRunning: async () => true, interactive: true });
  await withCiUnset(() => runInit([], restart.deps));
  expect(restart.rec.roleCalls).toEqual([]);
  const failed = fakeDeps({
    interactive: true,
    syncFilesystem: async () => {
      throw new Error("boom");
    },
  });
  await withCiUnset(() => runInit([], failed.deps));
  expect(failed.rec.roleCalls).toEqual([]);
});

test("a role step that throws is reported and init keeps its own exit code", async () => {
  const { deps, rec } = fakeDeps({ interactive: true });
  const broken = {
    ...deps,
    role: {
      ...deps.role,
      call: async () => {
        throw new Error("gateway went away");
      },
    },
  };
  await withCiUnset(() => runInit([], broken));
  expect(rec.err.join("\n")).toContain(
    "Could not finish setting Nimbus up for your role: gateway went away",
  );
  expect(process.exitCode).toBe(0);
});
