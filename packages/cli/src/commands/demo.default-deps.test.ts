import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import { defaultTourRunners } from "../lib/run-tour.ts";
import { GatewayNotRunningError } from "../lib/with-gateway-ipc.ts";
import type { CliPlatformPaths } from "../paths.ts";
import { defaultDemoDeps, runDemo, startDemoGateway } from "./demo.ts";
import { originalExitCode } from "./testing/demo.test-helpers.ts";

afterEach(() => {
  process.exitCode = originalExitCode;
});

// ── The production deps ──────────────────────────────────────────────────────────────────────
// Every case below runs on a fresh directory under the OS temp dir, or refuses before any path is
// touched. None reaches the real install: no case resolves a real root and then does I/O on it,
// and none can spawn a gateway (the one `start` case refuses at path resolution, its first line).

const tempRoots: string[] = [];
afterAll(() => {
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
});

function tempDemoPaths(): CliPlatformPaths {
  const root = mkdtempSync(join(tmpdir(), "nimbus-demo-cmd-"));
  tempRoots.push(root);
  const dataDir = join(root, "data");
  return {
    runtimeDir: dataDir,
    baseConfigDir: join(root, "config"),
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: join(root, "config"),
    dataDir,
    logDir: join(dataDir, "logs"),
    socketPath: join(root, "fake.sock"),
    extensionsDir: join(dataDir, "extensions"),
    tempDir: join(root, "tmp"),
    sandboxDir: join(root, "sandbox"),
    demo: true,
  };
}

/** Run `fn` with `NIMBUS_DEMO` set to `value` (or unset), restoring the previous value after. */
async function withNimbusDemoEnv(
  value: string | undefined,
  fn: () => Promise<void>,
): Promise<void> {
  const prev = process.env["NIMBUS_DEMO"];
  if (value === undefined) delete process.env["NIMBUS_DEMO"];
  else process.env["NIMBUS_DEMO"] = value;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env["NIMBUS_DEMO"];
    else process.env["NIMBUS_DEMO"] = prev;
  }
}

describe("defaultDemoDeps", () => {
  test("runDemo with the DEFAULT deps refuses a non-demo root before stopping or deleting anything", async () => {
    // Without NIMBUS_DEMO the default `paths` resolves the REAL root, which must never reach
    // `stop` / `removeDir` — the internal-error refusal is the only thing standing between a
    // mis-dispatched `nimbus demo reset` and the user's real data directory.
    await withNimbusDemoEnv(undefined, async () => {
      await expect(runDemo(["reset"])).rejects.toThrow(/NIMBUS_DEMO not set/);
    });
  });

  test("stop reports not-running for a root with no gateway state file", async () => {
    expect(await defaultDemoDeps.stop(tempDemoPaths())).toBe("not-running");
  });

  test("removeDir deletes a populated directory tree", () => {
    const { dataDir } = tempDemoPaths();
    mkdirSync(join(dataDir, "logs"), { recursive: true });
    writeFileSync(join(dataDir, "logs", "gateway.log"), "x");
    defaultDemoDeps.removeDir(dataDir);
    expect(existsSync(dataDir)).toBe(false);
  });

  test("start refuses at path resolution on an ambiguous NIMBUS_DEMO — no gateway is spawned", async () => {
    await withNimbusDemoEnv("yes", async () => {
      await expect(defaultDemoDeps.start()).rejects.toThrow(/must be 1 or unset/);
    });
  });

  test("seed with no running demo gateway rejects with the demo-root not-running message", async () => {
    const err = await defaultDemoDeps.seed(tempDemoPaths()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GatewayNotRunningError);
    expect((err as Error).message).toContain("(demo root)");
  });

  test("firePage with no running demo gateway rejects with the demo-root not-running message", async () => {
    const err = await defaultDemoDeps.firePage(tempDemoPaths()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GatewayNotRunningError);
    expect((err as Error).message).toContain("(demo root)");
  });

  // The tour is no longer dispatched through per-step deps: `nimbus demo` runs the SAME runner
  // table `nimbus wow` does, so a step cannot behave differently on one surface than on the other.
  test("runners IS defaultTourRunners — the demo shares the `nimbus wow` runner table", () => {
    expect(defaultDemoDeps.runners).toBe(defaultTourRunners);
  });

  test("locality with no running demo gateway rejects with the demo-root not-running message", async () => {
    const err = await defaultDemoDeps.locality(tempDemoPaths()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GatewayNotRunningError);
    expect((err as Error).message).toContain("(demo root)");
  });

  test("prove with no running demo gateway rejects with the demo-root not-running message", async () => {
    const err = await defaultDemoDeps.prove(tempDemoPaths(), 1, 2).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GatewayNotRunningError);
    expect((err as Error).message).toContain("(demo root)");
  });

  test("out writes to stdout verbatim", () => {
    const cap = createStreamCapture();
    cap.install();
    try {
      defaultDemoDeps.out("hello demo\n");
    } finally {
      cap.restore();
    }
    expect(cap.stdoutChunks.join("")).toBe("hello demo\n");
  });

  test("err writes to stderr verbatim", () => {
    const cap = createStreamCapture();
    cap.install();
    try {
      defaultDemoDeps.err("bad demo\n");
    } finally {
      cap.restore();
    }
    expect(cap.stderrChunks.join("")).toBe("bad demo\n");
  });
});

// `runStart` reports failure ONLY through `process.exitCode`. These pin how `defaultDemoDeps.start`
// reads that: with an injected start, so no gateway is spawned.
describe("startDemoGateway — reading runStart's exit code", () => {
  // These cases set `process.exitCode` on purpose, and Bun IGNORES an assignment of `undefined` —
  // so the file-level restore (to an `undefined` original) cannot undo a 1 set here, and the whole
  // `bun test` run would exit 1 with every test green. Restore the exact prior value instead; an
  // unset code is success, i.e. 0.
  let priorExitCode: typeof process.exitCode;
  beforeEach(() => {
    priorExitCode = process.exitCode ?? 0;
  });
  afterEach(() => {
    process.exitCode = priorExitCode;
  });

  test("starts with exactly --no-wizard, and a start that records no failure is success", async () => {
    process.exitCode = 0;
    const seen: string[][] = [];
    expect(
      await startDemoGateway(async (args) => {
        seen.push(args);
      }),
    ).toBe(true);
    expect(seen).toEqual([["--no-wizard"]]);
    expect(process.exitCode).toBe(0);
  });

  test("on success the exit code is put back to what it was before the start", async () => {
    process.exitCode = 5;
    expect(
      await startDemoGateway(async () => {
        process.exitCode = 0;
      }),
    ).toBe(true);
    expect(process.exitCode).toBe(5);
  });

  test("a failed start reports false and KEEPS its exit code for the process to exit with", async () => {
    process.exitCode = 0;
    expect(
      await startDemoGateway(async () => {
        process.exitCode = 1;
      }),
    ).toBe(false);
    expect(process.exitCode).toBe(1);
  });
});
