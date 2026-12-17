import { describe, expect, mock, test } from "bun:test";
import { benchLaunchesDesktopApp, runBench } from "./bench.ts";

describe("runBench (CLI command)", () => {
  test("--help is handled in-process and does not spawn a subprocess", async () => {
    const stdoutChunks: string[] = [];
    const spawnMock = mock(() => {
      throw new Error("Bun.spawn should not be called for --help");
    });
    const exit = await runBench(["--help"], {
      spawn: spawnMock as unknown as typeof Bun.spawn,
      stdout: (s) => stdoutChunks.push(s),
    });
    expect(exit).toBe(0);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(stdoutChunks.join("")).toMatch(/Usage:/);
  });

  test("-h short flag is handled in-process and does not spawn a subprocess", async () => {
    const stdoutChunks: string[] = [];
    const spawnMock = mock(() => {
      throw new Error("Bun.spawn should not be called for -h");
    });
    const exit = await runBench(["-h"], {
      spawn: spawnMock as unknown as typeof Bun.spawn,
      stdout: (s) => stdoutChunks.push(s),
    });
    expect(exit).toBe(0);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(stdoutChunks.join("")).toMatch(/nimbus bench/);
  });

  // 2026-12-12 Windows smoke pass: the released (compiled) `nimbus bench` spawned itself with the
  // runner's virtual path and printed "Unknown command: B:\\gateway\\src\\perf\\bench-runner.ts".
  test("without the runner's source (a compiled binary) it says what to run, and spawns nothing", async () => {
    const errChunks: string[] = [];
    const spawnMock = mock(() => {
      throw new Error("Bun.spawn should not be called without a runner");
    });
    const seen: string[] = [];
    const exit = await runBench(["--surface", "S3", "--runs", "1"], {
      spawn: spawnMock as unknown as typeof Bun.spawn,
      stderr: (s) => errChunks.push(s),
      runnerExists: (path) => {
        seen.push(path);
        return false;
      },
    });
    expect(exit).toBe(1);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(seen[0]).toMatch(/bench-runner\.ts$/);
    expect(errChunks.join("")).toContain("bun packages/cli/src/index.ts bench");
  });

  test("non-help args spawn the bench-runner subprocess and forward exit code", async () => {
    const calls: Array<{ cmd: string[]; opts?: unknown }> = [];
    const spawnMock = mock((cmd: string[], opts?: unknown) => {
      calls.push({ cmd, opts });
      return {
        exited: Promise.resolve(0),
        kill: () => {},
      } as unknown as ReturnType<typeof Bun.spawn>;
    });
    const exit = await runBench(
      ["--surface", "S2-a", "--runs", "1", "--corpus", "small", "--gha"],
      { spawn: spawnMock as unknown as typeof Bun.spawn },
    );
    expect(exit).toBe(0);
    expect(calls).toHaveLength(1);
    const cmd = calls[0]?.cmd ?? [];
    expect(cmd[0]).toMatch(/bun(?:\.exe)?$/);
    expect(cmd[1]).toMatch(/bench-runner\.ts$/);
    expect(cmd.slice(2)).toEqual([
      "--surface",
      "S2-a",
      "--runs",
      "1",
      "--corpus",
      "small",
      "--gha",
    ]);
  });

  test("non-zero subprocess exit propagates as the command exit code", async () => {
    const spawnMock = mock(() => {
      return {
        exited: Promise.resolve(2),
        kill: () => {},
      } as unknown as ReturnType<typeof Bun.spawn>;
    });
    const exit = await runBench(["--surface", "S2-a", "--reference"], {
      spawn: spawnMock as unknown as typeof Bun.spawn,
    });
    expect(exit).toBe(2);
  });

  test("non-number subprocess exit defaults to exit code 1", async () => {
    const spawnMock = mock(() => {
      return {
        exited: Promise.resolve(null),
        kill: () => {},
      } as unknown as ReturnType<typeof Bun.spawn>;
    });
    const exit = await runBench(["--all"], {
      spawn: spawnMock as unknown as typeof Bun.spawn,
    });
    expect(exit).toBe(1);
  });

  test("default stdout dep writes to process.stdout when not injected", async () => {
    // When no stdout dep is passed, the default writes to process.stdout.write.
    // We validate this by ensuring the help text is emitted via the default path
    // (no stdout dep, but capture process.stdout.write directly).
    const chunks: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (s: string | Uint8Array, ..._rest: unknown[]) => {
      chunks.push(typeof s === "string" ? s : new TextDecoder().decode(s));
      return true;
    };
    try {
      const spawnMock = mock(() => {
        throw new Error("should not spawn for --help");
      });
      const exit = await runBench(["--help"], {
        spawn: spawnMock as unknown as typeof Bun.spawn,
        // no stdout dep — exercises the `deps.stdout ?? (...)` falsy branch
      });
      expect(exit).toBe(0);
      expect(chunks.join("")).toMatch(/Usage:/);
    } finally {
      process.stdout.write = originalWrite;
    }
  });

  // 2026-12-12 Windows smoke pass: S3 killed the app after each sample, and the gateway the app
  // had started stayed running.
  describe("a desktop surface's gateway", () => {
    const exited = (code: number) =>
      mock(
        () =>
          ({ exited: Promise.resolve(code), kill: () => {} }) as unknown as ReturnType<
            typeof Bun.spawn
          >,
      ) as unknown as typeof Bun.spawn;

    test("is stopped when the run started it", async () => {
      const running = [false, true];
      const stops: number[] = [];
      const out: string[] = [];
      const exit = await runBench(["--surface", "S3", "--runs", "1"], {
        spawn: exited(0),
        stdout: (s) => out.push(s),
        gatewayRunning: async () => running.shift() ?? true,
        stopGateway: async () => {
          stops.push(1);
        },
      });
      expect(exit).toBe(0);
      expect(stops).toHaveLength(1);
      expect(out.join("")).toContain("Stopping the gateway the desktop app started");
    });

    test("is left alone when it was running before the bench, even after a failed run", async () => {
      const stops: number[] = [];
      const exit = await runBench(["--surface", "s5"], {
        spawn: exited(2),
        gatewayRunning: async () => true,
        stopGateway: async () => {
          stops.push(1);
        },
      });
      expect(exit).toBe(2);
      expect(stops).toHaveLength(0);
    });

    test("is never looked for on a surface that does not launch the app", async () => {
      let looked = false;
      await runBench(["--surface", "S2-a"], {
        spawn: exited(0),
        gatewayRunning: async () => {
          looked = true;
          return false;
        },
        stopGateway: async () => {
          throw new Error("must not stop");
        },
      });
      expect(looked).toBe(false);
    });
  });

  test("benchLaunchesDesktopApp names S3, S5 and --all only", () => {
    expect(benchLaunchesDesktopApp(["--surface", "S3"])).toBe(true);
    expect(benchLaunchesDesktopApp(["--surface", "s5"])).toBe(true);
    expect(benchLaunchesDesktopApp(["--all", "--gha"])).toBe(true);
    expect(benchLaunchesDesktopApp(["--surface", "S4"])).toBe(false);
    expect(benchLaunchesDesktopApp(["--surface"])).toBe(false);
    expect(benchLaunchesDesktopApp([])).toBe(false);
  });
});
