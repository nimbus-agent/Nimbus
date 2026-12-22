import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import type { SpawnFn } from "./config.ts";
import { makeTmp, runConfigEdit } from "./testing/config.test-helpers.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runConfigEdit", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("resolves when the editor exits with code 0", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnStub = (
      cmd: string,
      args: string[],
      _opts: { stdio: "inherit"; shell: boolean },
    ): EventEmitter => {
      calls.push({ cmd, args });
      const emitter = new EventEmitter();
      queueMicrotask(() => {
        emitter.emit("close", 0);
      });
      return emitter;
    };
    await runConfigEdit("/tmp/nimbus.toml", spawnStub);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["/tmp/nimbus.toml"]);
  });

  it("rejects when the editor exits non-zero", async () => {
    const spawnStub = (): EventEmitter => {
      const emitter = new EventEmitter();
      queueMicrotask(() => {
        emitter.emit("close", 2);
      });
      return emitter;
    };
    await expect(runConfigEdit("/tmp/nimbus.toml", spawnStub)).rejects.toThrow(
      /exited with code 2/,
    );
  });

  it("rejects when the editor exits with null code", async () => {
    const spawnStub = (): EventEmitter => {
      const emitter = new EventEmitter();
      queueMicrotask(() => {
        emitter.emit("close", null);
      });
      return emitter;
    };
    await expect(runConfigEdit("/tmp/nimbus.toml", spawnStub)).rejects.toThrow(
      /exited with code null/,
    );
  });

  it("rejects when the spawn emits an error", async () => {
    const spawnStub = (): EventEmitter => {
      const emitter = new EventEmitter();
      queueMicrotask(() => {
        // With no 'error' listener, emit() THROWS inside this microtask: an uncaught error that
        // leaves the awaited promise pending, and Bun 1.3 then hangs the whole run instead of
        // timing this test out. Settle through 'close' instead, so the regression this test exists
        // for (runConfigEdit not listening for 'error') fails HERE, fast, by message.
        if (emitter.listenerCount("error") === 0) {
          emitter.emit("close", -1);
          return;
        }
        emitter.emit("error", new Error("ENOENT editor"));
      });
      return emitter;
    };
    await expect(runConfigEdit("/tmp/nimbus.toml", spawnStub)).rejects.toThrow("ENOENT editor");
  });

  it("uses the EDITOR env var when set", async () => {
    const savedEditor = process.env["EDITOR"];
    process.env["EDITOR"] = "myeditor";
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnStub = (
      cmd: string,
      args: string[],
      _opts: { stdio: "inherit"; shell: boolean },
    ): EventEmitter => {
      calls.push({ cmd, args });
      const emitter = new EventEmitter();
      queueMicrotask(() => {
        emitter.emit("close", 0);
      });
      return emitter;
    };
    const tmp = makeTmp();
    try {
      await runConfigEdit(join(tmp, "nimbus.toml"), spawnStub);
    } finally {
      if (savedEditor === undefined) {
        delete process.env["EDITOR"];
      } else {
        process.env["EDITOR"] = savedEditor;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
    expect(calls[0]?.cmd).toBe("myeditor");
  });
});

// `runConfigEdit`'s per-OS behaviour — the fallback editor, and whether it runs through a shell —
// is chosen by its `platform` argument, so every CI leg checks both sides rather than only its own.
describe("runConfigEdit — per-platform editor fallback and the real default spawn", () => {
  let savedEditor: string | undefined;
  let tmp: string;

  beforeEach(() => {
    savedEditor = process.env["EDITOR"];
    delete process.env["EDITOR"];
    tmp = makeTmp();
  });
  afterEach(() => {
    if (savedEditor === undefined) delete process.env["EDITOR"];
    else process.env["EDITOR"] = savedEditor;
    rmSync(tmp, { recursive: true, force: true });
  });

  /** A spawn stub that records what it was asked to run and exits 0. */
  function recordingSpawn(): {
    spawnFn: SpawnFn;
    calls: Array<{ cmd: string; args: string[]; shell: boolean }>;
  } {
    const calls: Array<{ cmd: string; args: string[]; shell: boolean }> = [];
    const spawnFn: SpawnFn = (cmd, args, opts) => {
      calls.push({ cmd, args, shell: opts.shell });
      const emitter = new EventEmitter();
      queueMicrotask(() => {
        emitter.emit("close", 0);
      });
      return emitter;
    };
    return { spawnFn, calls };
  }

  it("with no EDITOR, opens notepad through the shell on win32 and vi without one elsewhere", async () => {
    const tomlPath = join(tmp, "nimbus.toml");
    const seen: Record<string, { cmd: string; shell: boolean }> = {};
    for (const platform of ["win32", "linux", "darwin"] as const) {
      const rec = recordingSpawn();
      await runConfigEdit(tomlPath, rec.spawnFn, platform);
      expect(rec.calls).toHaveLength(1);
      expect(rec.calls[0]?.args).toEqual([tomlPath]);
      seen[platform] = { cmd: rec.calls[0]?.cmd ?? "", shell: rec.calls[0]?.shell ?? false };
    }
    expect(seen).toEqual({
      win32: { cmd: "notepad", shell: true },
      linux: { cmd: "vi", shell: false },
      darwin: { cmd: "vi", shell: false },
    });
  });

  it("an EDITOR of only whitespace counts as unset, not as an editor named '   '", async () => {
    process.env["EDITOR"] = "   ";
    const rec = recordingSpawn();
    await runConfigEdit(join(tmp, "nimbus.toml"), rec.spawnFn, "linux");
    expect(rec.calls.map((c) => c.cmd)).toEqual(["vi"]);
  });

  // Not on macOS. There, a `node:child_process` child spawned inside a `bun test --parallel` worker
  // can exit without Bun ever seeing it (oven-sh/bun#41024, open), and the worker then hangs past
  // every per-test timeout. This test did exactly that on three macOS PR legs on 2026-10-16/17
  // (runs 38969407327, 38969543608, 39002089029), each idle at it for 19–22 min until the cap; the
  // test before it was the last one recorded each time. It passes `platform: "linux"`, so Linux
  // and Windows run the same branch of `runConfigEdit`; macOS would only exercise Bun's child
  // handling. Re-enable it once that issue is fixed in the Bun version CI pins.
  it.skipIf(process.platform === "darwin")(
    "with no spawnFn, really launches $EDITOR on the file and reports its exit code",
    async () => {
      // The editor is this test's own Bun binary, and the "file to edit" a script that exits 3 —
      // so a rejection naming code 3 can only come from a real child that ran it. `linux` means no
      // shell, so neither path needs quoting on any host, Windows included.
      const script = join(tmp, "exits-3.js");
      writeFileSync(script, "process.exit(3);\n", "utf8");
      process.env["EDITOR"] = process.execPath;
      await expect(runConfigEdit(script, undefined, "linux")).rejects.toThrow(
        `${process.execPath} exited with code 3`,
      );
    },
  );

  it("with no spawnFn, an editor that cannot be started rejects with the spawn error", async () => {
    process.env["EDITOR"] = join(tmp, "no-such-editor");
    const err = await runConfigEdit(join(tmp, "nimbus.toml"), undefined, "linux").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as NodeJS.ErrnoException).code).toBe("ENOENT");
  });
});
