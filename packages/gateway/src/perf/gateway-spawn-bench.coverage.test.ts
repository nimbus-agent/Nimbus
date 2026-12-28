import { describe, expect, test } from "bun:test";
import { spawnGatewayForBench } from "./gateway-spawn-bench.ts";
import { fakeSpawnEmitsMarker } from "./surfaces/spawn-test-helpers.ts";

/** A child that prints its marker then idles; kill() ends it. */
const IDLE_CHILD =
  "console.log('ready ' + (process.env.NIMBUS_SPAWN_BENCH_PROBE ?? 'unset')); setInterval(() => {}, 1000);";

describe("spawnGatewayForBench (real default spawn)", () => {
  test("uses Bun.spawn by default and forwards `env` on top of the parent env", async () => {
    let stdoutSeen = "";
    const result = await spawnGatewayForBench<number, void>({
      cmd: process.execPath,
      args: ["-e", IDLE_CHILD],
      readyMarker: /ready probe-value/,
      readyTimeoutMs: 20_000,
      env: { NIMBUS_SPAWN_BENCH_PROBE: "probe-value" },
      workload: async ({ pid }) => {
        stdoutSeen = "workload-ran";
        return pid;
      },
    });
    expect(stdoutSeen).toBe("workload-ran");
    expect(result.workloadResult).toBeGreaterThan(0);
    expect(result.samplerResult).toBeUndefined();
  });
});

describe("spawnGatewayForBench (fake spawn edge cases)", () => {
  test("stderr tail keeps only the last 20 non-empty lines and skips blank ones", async () => {
    const lines = Array.from({ length: 25 }, (_, i) => `line-${i}\n\n`);
    const promise = spawnGatewayForBench<void, void>({
      cmd: "fake",
      args: [],
      readyMarker: /never-matches/,
      readyTimeoutMs: 100,
      spawn: fakeSpawnEmitsMarker({
        stderrChunks: [lines.slice(0, 12).join(""), lines.slice(12).join("")],
        chunkDelayMs: 0,
      }),
      workload: async () => {},
    });
    let message = "";
    try {
      await promise;
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("--- last 20 stderr lines ---");
    expect(message).toContain("line-24");
    expect(message).not.toContain("line-4\n");
  });

  test("a timeout with no stderr output carries no stderr tail", async () => {
    const promise = spawnGatewayForBench<void, void>({
      cmd: "fake",
      args: [],
      readyMarker: /never-matches/,
      readyTimeoutMs: 40,
      spawn: fakeSpawnEmitsMarker({}),
      workload: async () => {},
    });
    await expect(promise).rejects.toThrow(/not ready in 40ms$/);
  });

  test("a kill() that throws and an exited promise that rejects never mask the workload result", async () => {
    const enc = new TextEncoder();
    const spawn = ((..._args: unknown[]) => {
      const exited = new Promise<number>((_resolve, reject) => {
        setTimeout(() => reject(new Error("exited rejected")), 60);
      });
      exited.catch(() => undefined);
      return {
        pid: 7,
        stdout: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode("ready\n"));
          },
        }),
        stderr: new ReadableStream<Uint8Array>({ start() {} }),
        exited,
        kill: () => {
          throw new Error("already dead");
        },
      };
    }) as unknown as typeof Bun.spawn;
    const result = await spawnGatewayForBench<string, void>({
      cmd: "fake",
      args: [],
      readyMarker: /ready/,
      spawn,
      workload: async () => "done",
    });
    expect(result.workloadResult).toBe("done");
  });
});
