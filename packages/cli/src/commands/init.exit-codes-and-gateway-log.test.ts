import { afterEach, expect, test } from "bun:test";
import { chmodSync, closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliPlatformPaths } from "../paths.ts";
import {
  asDemoSymbol,
  awaitGatewayState,
  defaultInitDeps,
  type GatewayLogTail,
  gatewayLogLines,
  initExitCode,
  readGatewayLogTail,
} from "./init.ts";
import { setupInitTests } from "./testing/init.test-helpers.ts";

const fixture = setupInitTests();

/**
 * Paths pinned entirely inside the test's temp dir.
 *
 * `dataDir` matters most: the gateway state file lives there and
 * NIMBUS_CONFIG_DIR does not relocate it, so without this the
 * `defaultInitDeps` tests would see whatever gateway is running on the
 * developer's machine and pass or fail by accident.
 */
function fakePaths(): CliPlatformPaths {
  return {
    runtimeDir: join(fixture.dir, "data"),
    baseConfigDir: fixture.configDir,
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: fixture.configDir,
    dataDir: join(fixture.dir, "data"),
    logDir: join(fixture.dir, "data", "logs"),
    socketPath: join(fixture.dir, "nimbus.sock"),
    extensionsDir: join(fixture.dir, "data", "extensions"),
    tempDir: join(fixture.dir, "tmp"),
    sandboxDir: join(fixture.dir, "sandbox"),
  };
}

// ---------------------------------------------------------- initExitCode

test("initExitCode maps every outcome to its documented code", () => {
  expect(initExitCode({ kind: "indexed", demo: null })).toBe(0);
  expect(initExitCode({ kind: "config-only" })).toBe(0);
  expect(initExitCode({ kind: "no-repo", gatewayUp: true })).toBe(0);
  expect(initExitCode({ kind: "no-repo", gatewayUp: false })).toBe(0);
  expect(initExitCode({ kind: "gateway-unavailable" })).toBe(2);
  expect(initExitCode({ kind: "restart-required" })).toBe(3);
  expect(initExitCode({ kind: "index-failed", message: "boom" })).toBe(3);
});

test("every failure outcome is non-zero and total failure is not collapsed into partial", () => {
  // The guard, stated once: a gateway that never came up can never share an
  // exit code with a run that actually indexed something.
  const failures = [
    initExitCode({ kind: "gateway-unavailable" }),
    initExitCode({ kind: "restart-required" }),
    initExitCode({ kind: "index-failed", message: "boom" }),
  ];
  for (const code of failures) {
    expect(code).not.toBe(0);
  }
  expect(initExitCode({ kind: "gateway-unavailable" })).not.toBe(
    initExitCode({ kind: "index-failed", message: "boom" }),
  );
  expect(new Set(failures).size).toBe(2);
});

// ------------------------------------------------------- gatewayLogLines

test("gatewayLogLines inlines the tail under its path", () => {
  const tail: GatewayLogTail = { path: "/logs/gateway.log", lines: ["a", "b"] };
  expect(gatewayLogLines(tail).join("\n")).toContain("/logs/gateway.log");
  expect(gatewayLogLines(tail).join("\n")).toContain("  | a");
  expect(gatewayLogLines(tail).join("\n")).toContain("  | b");
});

test("gatewayLogLines says so rather than implying an empty log is a clean one", () => {
  expect(gatewayLogLines({ path: "/logs/gateway.log", lines: [] }).join("\n")).toContain(
    "no readable lines",
  );
  expect(gatewayLogLines(null).join("\n")).toContain("no Gateway log");
});

test("gatewayLogLines prints a fatal message whole, in place of the tail of stack frames", () => {
  const command = `  ${"x".repeat(300)}`;
  const lines = gatewayLogLines({
    path: "/logs/g.log",
    lines: ["at main"],
    fatal: ["No bus.", command],
  });
  expect(lines).toEqual(["No bus.", command, "", "Gateway log: /logs/g.log"]);
  expect(gatewayLogLines({ path: "/logs/g.log", lines: [], fatal: ["No bus."] })[0]).toBe(
    "No bus.",
  );
});

test("readGatewayLogTail carries the fatal message of the newest launch", () => {
  const logDir = join(fixture.dir, "logs-fatal");
  mkdirSync(logDir, { recursive: true });
  writeFileSync(
    join(logDir, "gateway-2026-12-23.log"),
    "--- x nimbus: spawning gateway (g) ---\n[2026-12-23T06:21:36.049Z] [gateway] fatal: PlatformInitError: No bus.\nRun this.\n    at main (g:1:1)\n",
    "utf8",
  );
  expect(readGatewayLogTail(logDir)?.fatal).toEqual(["No bus.", "Run this."]);
});

// ---------------------------------------------------- readGatewayLogTail

test("readGatewayLogTail returns null when there is no log directory at all", () => {
  expect(readGatewayLogTail(join(fixture.dir, "definitely-absent"))).toBeNull();
});

test("readGatewayLogTail returns null when the directory holds no gateway log", () => {
  const logDir = join(fixture.dir, "logs-empty");
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, "cli-2026-07-29.log"), "not a gateway log\n", "utf8");
  expect(readGatewayLogTail(logDir)).toBeNull();
});

test("readGatewayLogTail picks the newest gateway log and returns its last lines", async () => {
  const logDir = join(fixture.dir, "logs");
  mkdirSync(logDir, { recursive: true });
  const older = join(logDir, "gateway-2026-07-28.log");
  const newer = join(logDir, "gateway-2026-07-29.log");
  writeFileSync(older, "[gateway] yesterday\n", "utf8");
  // Distinct mtimes without relying on filename ordering.
  await new Promise((r) => setTimeout(r, 10));
  writeFileSync(newer, "[gateway] one\n[gateway] two\n[gateway] three\n\n", "utf8");

  const tail = readGatewayLogTail(logDir, 2);
  expect(tail?.path).toBe(newer);
  // Last two non-empty lines, in order, with the `[gateway] ` prefix stripped.
  expect(tail?.lines).toEqual(["two", "three"]);
});

test("readGatewayLogTail ignores a directory that happens to be named like a log", () => {
  const logDir = join(fixture.dir, "logs-dir-entry");
  mkdirSync(join(logDir, "gateway-decoy.log"), { recursive: true });
  expect(readGatewayLogTail(logDir)).toBeNull();
});

test("readGatewayLogTail never emits a fragment when the log exceeds its read window", () => {
  // A long-lived gateway log is far bigger than the tail window, so the read
  // starts mid-line. That leading fragment is not a log line and must not be
  // shown as one.
  const logDir = join(fixture.dir, "logs-big");
  mkdirSync(logDir, { recursive: true });
  const p = join(logDir, "gateway-2026-07-29.log");
  const body = Array.from({ length: 4000 }, (_, i) => `[gateway] line ${String(i)}`).join("\n");
  writeFileSync(p, `${body}\n`, "utf8");
  expect(body.length).toBeGreaterThan(16_384);

  const tail = readGatewayLogTail(logDir, 3);
  expect(tail?.lines).toEqual(["line 3997", "line 3998", "line 3999"]);
  // Ask for far more than the window holds: every line returned is a whole one.
  for (const line of readGatewayLogTail(logDir, 5000)?.lines ?? []) {
    expect(line).toMatch(/^line \d+$/);
  }
});

test("readGatewayLogTail reports an empty log as empty rather than as missing", () => {
  const logDir = join(fixture.dir, "logs-blank");
  mkdirSync(logDir, { recursive: true });
  const p = join(logDir, "gateway-2026-07-29.log");
  writeFileSync(p, "", "utf8");
  expect(readGatewayLogTail(logDir)).toEqual({ path: p, lines: [] });
});

test("readGatewayLogTail reports a log it cannot open as present-but-unreadable, never as missing", () => {
  const logDir = join(fixture.dir, "logs-unreadable");
  mkdirSync(logDir, { recursive: true });
  const p = join(logDir, "gateway-2026-07-29.log");
  writeFileSync(p, "[gateway] started\n", "utf8");
  chmodSync(p, 0o000);
  try {
    // SELF-VALIDATING: mode bits refuse an open only on POSIX for a non-root user (CI's Linux and
    // macOS legs). On Windows or as root the file is simply readable, and its line comes back.
    let openRefused = false;
    try {
      closeSync(openSync(p, "r"));
    } catch {
      openRefused = true;
    }
    // The stat that picked this file as the newest log still succeeds, so the report names it.
    expect(readGatewayLogTail(logDir)).toEqual({
      path: p,
      lines: openRefused ? [] : ["started"],
    });
  } finally {
    chmodSync(p, 0o644);
  }
});

// ------------------------------------------------- awaitGatewayState (race)
//
// The gateway binds its IPC socket and only THEN writes gateway.json
// (packages/gateway/src/index.ts: `await platform.ipc.start()` precedes
// `writeGatewayStateFile`). `runStart` returns as soon as the socket answers,
// so a one-shot state read straight afterwards can miss a gateway that is
// perfectly healthy — and now that a dead gateway exits 2, that miss would be
// a FALSE failure on a working machine.

test("awaitGatewayState waits out the bind→state-file gap instead of failing", async () => {
  let reads = 0;
  const ok = await awaitGatewayState({
    readState: async () => {
      reads += 1;
      // Absent for the first two polls, exactly like the real race.
      return reads > 2 ? { pid: 1, socketPath: "s" } : undefined;
    },
    timeoutMs: 5_000,
    pollMs: 10,
    now: () => 0,
    sleep: async () => {},
  });
  expect(ok).toBe(true);
  expect(reads).toBe(3);
});

test("awaitGatewayState still gives up — a state file that never lands is a failure", async () => {
  let clock = 0;
  const ok = await awaitGatewayState({
    readState: async () => undefined,
    timeoutMs: 100,
    pollMs: 10,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  expect(ok).toBe(false);
});

test("awaitGatewayState does not poll at all when the state file is already there", async () => {
  let reads = 0;
  const ok = await awaitGatewayState({
    readState: async () => {
      reads += 1;
      return { pid: 1, socketPath: "s" };
    },
    timeoutMs: 5_000,
    pollMs: 10,
    sleep: async () => {
      throw new Error("must not sleep when the gateway is already registered");
    },
  });
  expect(ok).toBe(true);
  expect(reads).toBe(1);
});

test("awaitGatewayState's defaults: polls every 50 ms and gives up after 5 s", async () => {
  // Only timeoutMs/pollMs are left to default; the clock is injected so this is exact and instant.
  let clock = 0;
  const sleeps = new Set<number>();
  let reads = 0;
  const ok = await awaitGatewayState({
    readState: async () => {
      reads += 1;
      return undefined;
    },
    now: () => clock,
    sleep: async (ms) => {
      sleeps.add(ms);
      clock += ms;
    },
  });
  expect(ok).toBe(false);
  expect([...sleeps]).toEqual([50]);
  expect(clock).toBe(5_000);
  // One read per 50 ms step across 5 s, plus the read at t=0.
  expect(reads).toBe(101);
});

test("awaitGatewayState defaults terminate against a real clock", async () => {
  // No injected clock: proves the production defaults cannot spin forever.
  expect(
    await awaitGatewayState({ readState: async () => undefined, timeoutMs: 1, pollMs: 1 }),
  ).toBe(false);
});

afterEach(() => {
  // Bun leaks process.exitCode across test files unless it is reset explicitly.
  process.exitCode = 0;
});

// ------------------------------------------------- asDemoSymbol (wire input)

test("asDemoSymbol accepts a well-formed reply", () => {
  expect(asDemoSymbol({ file: "a.ts", line: 3, name: "f" })).toEqual({
    file: "a.ts",
    line: 3,
    name: "f",
  });
});

test("asDemoSymbol defaults a missing name rather than rejecting the reply", () => {
  expect(asDemoSymbol({ file: "a.ts", line: 3 })?.name).toBe("symbol");
  expect(asDemoSymbol({ file: "a.ts", line: 3, name: 7 })?.name).toBe("symbol");
});

for (const bad of [
  null,
  undefined,
  "nope",
  7,
  {},
  { file: "a.ts" },
  { line: 3 },
  { file: 1, line: 3 },
  { file: "a.ts", line: "3" },
  { file: "a.ts", line: Number.NaN },
  { file: "a.ts", line: Number.POSITIVE_INFINITY },
]) {
  test(`asDemoSymbol rejects ${JSON.stringify(bad) ?? "undefined"}`, () => {
    // A malformed hint must degrade to the generic next step, never crash init
    // or print a location that does not exist.
    expect(asDemoSymbol(bad)).toBeNull();
  });
}

// ----------------------------------------------------------- defaultInitDeps

test("defaultInitDeps reads configDir from the supplied paths", () => {
  const deps = defaultInitDeps(fakePaths());
  expect(deps.configDir).toBe(join(fixture.dir, "config"));
  expect(deps.cwd).toBe(process.cwd());
});

test("defaultInitDeps reports no gateway when no state file exists", async () => {
  // The state file lives under dataDir, which NIMBUS_CONFIG_DIR does not move —
  // hence the injected paths, so this cannot read a real running gateway.
  await expect(defaultInitDeps(fakePaths()).gatewayRunning()).resolves.toBe(false);
});

test("defaultInitDeps effects fail loudly when the gateway is absent", async () => {
  const deps = defaultInitDeps(fakePaths());
  await expect(deps.syncFilesystem()).rejects.toThrow(/Gateway is not running/);
  await expect(deps.demoSymbol("/repo")).rejects.toThrow(/Gateway is not running/);
});

test("defaultInitDeps reads the gateway log tail from the supplied logDir", () => {
  const paths = fakePaths();
  expect(defaultInitDeps(paths).gatewayLogTail()).toBeNull();
  mkdirSync(paths.logDir, { recursive: true });
  const p = join(paths.logDir, "gateway-2026-07-29.log");
  writeFileSync(p, "[gateway] starting embedding runtime\n", "utf8");
  expect(defaultInitDeps(paths).gatewayLogTail()).toEqual({
    path: p,
    lines: ["starting embedding runtime"],
  });
});

test("defaultInitDeps log/error write to the console without throwing", () => {
  const deps = defaultInitDeps(fakePaths());
  expect(() => {
    deps.log("");
    deps.error("");
  }).not.toThrow();
});
