/**
 * A sandboxed child on Windows is never handed a console: what the wrapper passes in place of one,
 * what the Windows runner refuses, and the copy of a replaced stream. The real consoles are in
 * `test/integration/platform/win32-windowless-console.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";

import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import {
  consoleStreamsHandedDown,
  isConsoleFd,
  isolatingStdio,
  relayChildOutput,
} from "./console-streams.ts";
import { createWin32SandboxRunner } from "./win32.ts";

const consoles =
  (...fds: number[]) =>
  (fd: number): boolean =>
    fds.includes(fd);

describe("isolatingStdio", () => {
  test("off Windows every stream is passed on, console or not", () => {
    for (const platform of ["linux", "darwin"] as const) {
      expect(isolatingStdio(platform, consoles(0, 1, 2))).toEqual([
        "inherit",
        "inherit",
        "inherit",
      ]);
    }
  });

  test("on Windows a stream that is not a console is passed on", () => {
    expect(isolatingStdio("win32", consoles())).toEqual(["inherit", "inherit", "inherit"]);
  });

  test("on Windows a console stdin is closed, and a console stdout or stderr becomes a pipe", () => {
    expect(isolatingStdio("win32", consoles(2))).toEqual(["inherit", "inherit", "pipe"]);
    expect(isolatingStdio("win32", consoles(1))).toEqual(["inherit", "pipe", "inherit"]);
    expect(isolatingStdio("win32", consoles(0))).toEqual(["ignore", "inherit", "inherit"]);
    expect(isolatingStdio("win32", consoles(0, 1, 2))).toEqual(["ignore", "pipe", "pipe"]);
  });

  test("what it returns hands no console down", () => {
    const isConsole = consoles(0, 1, 2);
    expect(consoleStreamsHandedDown(isolatingStdio("win32", isConsole), isConsole)).toEqual([]);
  });
});

describe("consoleStreamsHandedDown", () => {
  test("no stdio means three pipes: nothing is handed down", () => {
    expect(consoleStreamsHandedDown(undefined, consoles(0, 1, 2))).toEqual([]);
  });

  test("a string applies to all three streams", () => {
    expect(consoleStreamsHandedDown("inherit", consoles(0, 2))).toEqual(["stdin", "stderr"]);
    expect(consoleStreamsHandedDown("pipe", consoles(0, 1, 2))).toEqual([]);
    expect(consoleStreamsHandedDown("ignore", consoles(0, 1, 2))).toEqual([]);
  });

  test("an inherited stream counts only when it is a console", () => {
    expect(consoleStreamsHandedDown(["pipe", "pipe", "inherit"], consoles(2))).toEqual(["stderr"]);
    expect(consoleStreamsHandedDown(["pipe", "pipe", "inherit"], consoles())).toEqual([]);
    expect(consoleStreamsHandedDown(["inherit", "pipe", "pipe"], consoles(2))).toEqual([]);
  });

  test("a descriptor, or a stream that has one, is checked as itself", () => {
    // Descriptor 9 given as the child's stderr, as a test or a caller that opened the console does.
    expect(consoleStreamsHandedDown(["pipe", "pipe", 9], consoles(9))).toEqual(["stderr"]);
    expect(consoleStreamsHandedDown(["pipe", 9, "pipe"], consoles(2))).toEqual([]);
    const stream = { fd: 7 } as unknown as NodeJS.WriteStream;
    expect(consoleStreamsHandedDown(["pipe", stream, "pipe"], consoles(7))).toEqual(["stdout"]);
  });

  test("a missing entry is a pipe, and entries past the third are not the child's streams", () => {
    expect(consoleStreamsHandedDown(["inherit"], consoles(0, 1, 2))).toEqual(["stdin"]);
    expect(
      consoleStreamsHandedDown(["pipe", "pipe", "pipe", "inherit"], consoles(0, 1, 2, 3)),
    ).toEqual([]);
    expect(consoleStreamsHandedDown([null, undefined, "inherit"], consoles(0, 1))).toEqual([]);
  });
});

describe("isConsoleFd", () => {
  test("a descriptor that is not open is not a console", () => {
    expect(isConsoleFd(987_654)).toBe(false);
    expect(isConsoleFd(-1)).toBe(false);
  });
});

/** A sink that keeps what it is given and counts how often it is ended. */
function collector(): { sink: Writable; text: () => string; ended: () => boolean } {
  const chunks: Buffer[] = [];
  let ended = false;
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      chunks.push(Buffer.from(chunk));
      // Later than the write call returns, as a real stream's write is.
      setTimeout(done, 5);
    },
    final(done) {
      ended = true;
      done();
    },
  });
  return { sink, text: () => Buffer.concat(chunks).toString("utf8"), ended: () => ended };
}

describe("relayChildOutput", () => {
  test("a child with no piped stream has nothing to copy", () => {
    const out = collector();
    expect(relayChildOutput({}, { stdout: out.sink, stderr: out.sink })).toBeNull();
    expect(
      relayChildOutput({ stdout: null, stderr: null }, { stdout: out.sink, stderr: out.sink }),
    ).toBeNull();
  });

  test("copies each stream to its own sink, and resolves only when the sink has the last of it", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const out = collector();
    const err = collector();
    const relayed = relayChildOutput({ stdout, stderr }, { stdout: out.sink, stderr: err.sink });
    stdout.write("one ");
    stderr.write("warning ");
    stdout.end("two");
    stderr.end("last line\n");
    await relayed;
    expect(out.text()).toBe("one two");
    expect(err.text()).toBe("warning last line\n");
    // The sinks are the wrapper's own streams: they stay open.
    expect(out.ended()).toBe(false);
    expect(err.ended()).toBe(false);
  });

  test("does not resolve while a copied stream is still open", async () => {
    const stderr = new PassThrough();
    const err = collector();
    const relayed = relayChildOutput({ stderr }, { stdout: err.sink, stderr: err.sink });
    stderr.write("still running");
    const state = await Promise.race([
      relayed?.then(() => "resolved"),
      new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 50)),
    ]);
    expect(state).toBe("pending");
    stderr.end();
    await relayed;
    expect(err.text()).toBe("still running");
  });

  test("a stream that fails ends the copy without throwing", async () => {
    const stderr = new PassThrough();
    const err = collector();
    const relayed = relayChildOutput({ stderr }, { stdout: err.sink, stderr: err.sink });
    stderr.destroy(new Error("pipe broke"));
    await relayed;
    expect(err.ended()).toBe(false);
  });

  test("a sink that fails ends the copy without throwing", async () => {
    const stderr = new PassThrough();
    const sink = new Writable({
      write(_chunk, _enc, done) {
        done(new Error("console gone"));
      },
    });
    const relayed = relayChildOutput({ stderr }, { stdout: sink, stderr: sink });
    stderr.write("x");
    // The stream is never ended here, so only the sink's failure can end the copy.
    expect(await relayed).toBeUndefined();
    expect(sink.errored?.message).toBe("console gone");
    // What the child writes next is still read, and dropped.
    expect(stderr.readableFlowing).toBe(true);
  });
});

describe("the Windows runner refuses to hand a console down", () => {
  const HELPER_ENV = "NIMBUS_SANDBOX_HELPER_PATH";
  const REAL_HELPER = join(
    import.meta.dir,
    "../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe",
  );
  // Off Windows a shell script stands in for the helper (the refusal is made before any child is
  // started, so nothing here waits on a process). On Windows the real helper, where it is built;
  // the runner is pointed at it, since its own search does not look in the source tree.
  const windowsHelper = process.env[HELPER_ENV] ?? REAL_HELPER;
  const runs = process.platform !== "win32" || existsSync(windowsHelper);

  let tmp = "";
  let log = "";
  let priorHelper: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-console-refusal-"));
    log = join(tmp, "calls.log");
    priorHelper = process.env[HELPER_ENV];
    if (process.platform === "win32") {
      process.env[HELPER_ENV] = windowsHelper;
    } else {
      const helper = join(tmp, "fake-sandbox-helper");
      writeFileSync(
        helper,
        [
          "#!/bin/sh",
          'if [ "$1" = "--check-caps" ]; then echo OK; exit 0; fi',
          `printf '%s\\n' "$*" >> '${log}'`,
          "exit 0",
        ].join("\n"),
      );
      chmodSync(helper, 0o755);
      process.env[HELPER_ENV] = helper;
    }
  });

  afterEach(() => {
    if (priorHelper === undefined) delete process.env[HELPER_ENV];
    else process.env[HELPER_ENV] = priorHelper;
    rmSync(tmp, { recursive: true, force: true });
  });

  test.skipIf(!runs)("names the stream, and runs the helper for nothing", () => {
    const runner = createWin32SandboxRunner({ isConsole: consoles(2) });
    expect(runner.isFullyActive()).toBe(true);
    const policy = {
      id: "console-refusal-probe",
      permissions: { network: [], filesystem: { read: [], write: [] } },
    };
    const opts = { policy, env: { PATH: process.env["PATH"] ?? "" }, cwd: tmp };
    expect(() =>
      runner.spawn("child-cmd", [], { ...opts, stdio: ["pipe", "pipe", "inherit"] }),
    ).toThrow(/refusing to hand this process's console to a sandboxed child \(stderr\)/);
    expect(() => runner.spawn("child-cmd", [], { ...opts, stdio: "inherit" })).toThrow(
      /\(stderr\)/,
    );
    // No grant was made and no child was started: the stand-in was never run for the launch.
    if (process.platform !== "win32") {
      expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe("");
    }
  });
});

test("a sink that breaks does not stop the child: the rest is read and dropped", async () => {
  const child = spawn(
    process.execPath,
    ["-e", 'for (let i = 0; i < 64; i += 1) process.stderr.write("x".repeat(65536));'],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true, env: extensionProcessEnv({}) },
  );
  const broken = new Writable({
    write(_chunk, _enc, done) {
      done(new Error("the terminal is gone"));
    },
  });
  const exited = once(child, "exit");
  await relayChildOutput({ stderr: child.stderr }, { stdout: broken, stderr: broken });
  expect((await exited)[0]).toBe(0);
});

test("a sink that broke is not written to again when the stream ends", async () => {
  const stderr = new PassThrough();
  const broken = new PassThrough();
  const relayed = relayChildOutput({ stderr }, { stdout: broken, stderr: broken });
  broken.emit("error", new Error("the terminal is gone"));
  await relayed;
  let writes = 0;
  broken.write = () => {
    writes += 1;
    return true;
  };
  const ended = once(stderr, "end");
  stderr.end("late");
  await ended;
  expect(writes).toBe(0);
});
