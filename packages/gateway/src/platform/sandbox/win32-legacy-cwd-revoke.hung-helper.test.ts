import type { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "pino";
import {
  BOOT_REVOKE_CALL_TIMEOUT_MS,
  deadlineHelperRunner,
  HelperCallTimeoutError,
  type HelperChild,
  type HelperSpawn,
  legacyDataDirGrantIds,
  nodeHelperSpawn,
  revokeLegacyDataDirGrantsAtBoot,
} from "./win32-reap.ts";

/** A fake helper process that never exits on its own; records argv and kills. */
function neverExiting(): { spawn: HelperSpawn; launched: string[][]; kills: number[] } {
  const launched: string[][] = [];
  const kills: number[] = [];
  return {
    launched,
    kills,
    spawn: (_helper, argv) => {
      launched.push([...argv]);
      let resolveExit: (code: number | null) => void = () => {};
      const child: HelperChild = {
        exited: new Promise<number | null>((r) => {
          resolveExit = r;
        }),
        kill: () => {
          kills.push(launched.length);
          resolveExit(null);
        },
      };
      return child;
    },
  };
}

describe("deadlineHelperRunner (per-call boot-revoke timeout)", () => {
  it("the production deadline is 15 000 ms", () => {
    expect(BOOT_REVOKE_CALL_TIMEOUT_MS).toBe(15_000);
  });

  it("resolves on a zero exit and rejects on a non-zero one", async () => {
    const exitWith =
      (code: number | null): HelperSpawn =>
      () => ({ exited: Promise.resolve(code), kill: () => {} });
    await expect(deadlineHelperRunner("h", exitWith(0), 1_000)(["x"])).resolves.toBeUndefined();
    await expect(deadlineHelperRunner("h", exitWith(5), 1_000)(["x"])).rejects.toThrow(
      /exited with code 5/,
    );
    await expect(deadlineHelperRunner("h", exitWith(null), 1_000)(["x"])).rejects.toThrow(
      /exited with code null/,
    );
  });

  it("a launch failure rejects", async () => {
    const failing: HelperSpawn = () => ({
      exited: Promise.reject(new Error("ENOENT")),
      kill: () => {},
    });
    await expect(deadlineHelperRunner("h", failing, 1_000)(["x"])).rejects.toThrow(/ENOENT/);
  });

  it("a never-exiting helper is killed at the deadline and the call rejects with a timeout", async () => {
    const fake = neverExiting();
    const started = performance.now();
    const err = await deadlineHelperRunner(
      "h",
      fake.spawn,
      25,
    )(["--revoke"]).catch((e: unknown) => e);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(err).toBeInstanceOf(HelperCallTimeoutError);
    expect(fake.kills).toEqual([1]);
  });

  it("a kill that throws still rejects with the timeout", async () => {
    const hung: HelperSpawn = () => ({
      exited: new Promise<number | null>(() => {}),
      kill: () => {
        throw new Error("already gone");
      },
    });
    await expect(deadlineHelperRunner("h", hung, 10)(["x"])).rejects.toBeInstanceOf(
      HelperCallTimeoutError,
    );
  });
});

describe("revokeLegacyDataDirGrantsAtBoot — a hung helper", () => {
  const bootLogger = () => {
    const infos: unknown[][] = [];
    const warns: unknown[][] = [];
    const l = {
      info: (...a: unknown[]) => {
        infos.push(a);
      },
      warn: (...a: unknown[]) => {
        warns.push(a);
      },
    };
    return { infos, warns, logger: l as unknown as Logger };
  };

  it("times out, writes no marker, warns, stops after the first hang, and resolves within the deadline", async () => {
    const fake = neverExiting();
    const written: string[] = [];
    const { logger, infos, warns } = bootLogger();
    const started = performance.now();
    await revokeLegacyDataDirGrantsAtBoot({
      db: {} as Database,
      dataDir: "D",
      logger,
      seams: {
        platform: "win32",
        helperPath: () => "C:/helper.exe",
        helperExists: () => true,
        helperRun: (h) => deadlineHelperRunner(h, fake.spawn, 25),
        listUserServiceIds: () => ["mcp_a"],
        markerExists: () => false,
        writeMarker: (m) => {
          written.push(m);
        },
      },
    });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(written).toHaveLength(0);
    expect(infos).toHaveLength(0);
    // One helper call, not one per id: a hang ends the pass rather than waiting out every deadline.
    expect(fake.launched).toHaveLength(1);
    expect(fake.kills).toEqual([1]);
    expect(warns).toHaveLength(1);
    const [fields, msg] = warns[0] as [{ failed: string[]; timedOut: boolean }, string];
    expect(fields.timedOut).toBe(true);
    expect(fields.failed).toEqual(legacyDataDirGrantIds(["mcp_a"]));
    expect(msg).toMatch(/timed out; will retry next boot/);
  });

  it("the PRODUCTION runner (no helperRun override) treats an unlaunchable helper as a failure", async () => {
    const written: string[] = [];
    const { logger, infos, warns } = bootLogger();
    const missing = join(tmpdir(), `nimbus-no-such-helper-${process.pid}.exe`);
    await revokeLegacyDataDirGrantsAtBoot({
      db: {} as Database,
      dataDir: "D",
      logger,
      seams: {
        platform: "win32",
        helperPath: () => missing,
        helperExists: () => true,
        listUserServiceIds: () => [],
        markerExists: () => false,
        writeMarker: (m) => {
          written.push(m);
        },
      },
    });
    expect(written).toHaveLength(0);
    expect(infos).toHaveLength(0);
    expect(warns).toHaveLength(1);
    const [fields] = warns[0] as [{ failed: string[]; timedOut: boolean }];
    expect(fields.timedOut).toBe(false);
    expect(fields.failed).toEqual(legacyDataDirGrantIds([]));
  });
});

describe("nodeHelperSpawn", () => {
  it("reports a real child's exit code", async () => {
    const child = nodeHelperSpawn(process.execPath, ["-e", "process.exit(3)"]);
    expect(await child.exited).toBe(3);
  });

  it("kill ends a real child that would otherwise run on", async () => {
    const child = nodeHelperSpawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    child.kill();
    const code = await child.exited;
    expect(code).not.toBe(0);
  });

  it("rejects when the executable does not exist", async () => {
    const child = nodeHelperSpawn(join(tmpdir(), `nimbus-missing-${process.pid}.exe`), []);
    await expect(child.exited).rejects.toThrow();
  });
});
