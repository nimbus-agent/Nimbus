import { describe, expect, test } from "bun:test";
import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";

import {
  HANDSHAKE_DECLARED_ENV,
  HANDSHAKE_LABEL_ENV,
  HANDSHAKE_REASON_FILE_ENV,
} from "../handshake-spec.ts";
import {
  type HandshakeProcessDeps,
  handshakeChildEnv,
  registerStopSignals,
  runHandshakeProcess,
  stopChild,
  writeReasonFileToDisk,
} from "./handshake-process.ts";

const FIXTURE = join(import.meta.dir, "__fixtures__", "hello-child.ts");
const BOUNDS = { eofGraceMs: 300, termGraceMs: 300 } as const;
const REASON_PATH = join(tmpdir(), "nimbus-handshake-test", "reason");

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Resolves the `pid=<n>` a fixture writes first to its (piped) stderr; collects the rest. */
function watchStderr(child: ChildProcess): { pid: Promise<number>; text: () => string } {
  let text = "";
  let resolvePid = (_: number): void => {};
  const pid = new Promise<number>((r) => {
    resolvePid = r;
  });
  child.stderr?.on("data", (b: Buffer) => {
    text += b.toString("utf8");
    const m = /pid=(\d+)/.exec(text);
    if (m !== null) resolvePid(Number(m[1]));
  });
  return { pid, text: () => text };
}

function spawnFixture(mode: string): ChildProcess {
  return spawn(process.execPath, [FIXTURE, mode], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function harness(
  mode: string,
  env: Record<string, string | undefined>,
  opts: { slowParentOut?: boolean } = {},
) {
  const parentIn = new PassThrough();
  const out: Buffer[] = [];
  let parentOut: PassThrough | Writable;
  if (opts.slowParentOut === true) {
    // A sink like a real pipe under load: each write completes later, and a byte counts as
    // delivered only when its callback fires. A flowing PassThrough accepts pipe writes
    // synchronously, so it cannot tell a relay that awaits the flush from one that does not.
    parentOut = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        setTimeout(() => {
          out.push(chunk);
          callback();
        }, 5);
      },
    });
  } else {
    const passThrough = new PassThrough();
    passThrough.on("data", (b: Buffer) => out.push(b));
    parentOut = passThrough;
  }
  const stderr: string[] = [];
  const reasonWrites: [string, string][] = [];
  let fireStop = (): void => {};
  let watched: ReturnType<typeof watchStderr> | undefined;
  let resolveSpawned = (_: ReturnType<typeof watchStderr>): void => {};
  const spawned = new Promise<ReturnType<typeof watchStderr>>((r) => {
    resolveSpawned = r;
  });
  // The real spawn, with the child's stderr piped instead of inherited so the test can read `pid=`.
  const pipedSpawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    watched = watchStderr(child);
    resolveSpawned(watched);
    return child;
  }) as typeof spawn;
  const deps: HandshakeProcessDeps = {
    env: { ...process.env, ...env },
    spawn: pipedSpawn,
    parentIn,
    parentOut,
    onStopSignal: (cb) => {
      fireStop = cb;
    },
    writeReasonFile: (path, token) => {
      reasonWrites.push([path, token]);
    },
    stderr: (line) => stderr.push(line),
    timeoutMs: 2_000,
    stopBounds: BOUNDS,
  };
  const code = runHandshakeProcess([process.execPath, FIXTURE, mode], deps);
  return {
    code,
    parentIn,
    parentOut,
    out: () => Buffer.concat(out).toString("utf8"),
    outBytes: () => Buffer.concat(out),
    stderr,
    reasonWrites,
    stop: () => fireStop(),
    spawned,
    childStderr: () => watched?.text() ?? "",
  };
}

const DECLARED = { [HANDSHAKE_DECLARED_ENV]: '["1"]' };

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("waitFor: timed out");
    await Bun.sleep(10);
  }
}

describe("runHandshakeProcess", () => {
  test("speak: a request sent before the handshake completes is relayed after it", async () => {
    const h = harness("speak", {
      ...DECLARED,
      [HANDSHAKE_LABEL_ENV]: "acme.speak@1.0.0",
      [HANDSHAKE_REASON_FILE_ENV]: REASON_PATH,
    });
    h.parentIn.write('{"jsonrpc":"2.0","id":1}\n');
    await waitFor(() => h.out().includes("\n"));
    expect(h.out()).toBe('echo:{"jsonrpc":"2.0","id":1}\n');
    h.parentIn.end();
    expect(await h.code).toBe(0);
    // None of the three role-only keys reached the child.
    expect(h.childStderr()).not.toContain("env=");
    expect(h.stderr).toEqual([]);
    expect(h.reasonWrites).toEqual([]);
  }, 15_000);

  test("speak: a stop signal after the handshake ends the child through stdin EOF", async () => {
    const h = harness("speak", DECLARED);
    h.parentIn.write('{"id":2}\n');
    await waitFor(() => h.out().includes("\n"));
    h.stop();
    expect(await h.code).toBe(0);
  }, 15_000);

  test("speak: an error on the role's stdout (the client went away) stops the child", async () => {
    const h = harness("speak", DECLARED);
    h.parentIn.write('{"id":4}\n');
    await waitFor(() => h.out().includes("\n"));
    h.parentOut.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    expect(await h.code).toBe(0);
  }, 15_000);

  test("speak: a child killed after the handshake exits with its signal's code", async () => {
    const h = harness("speak", DECLARED);
    const pid = await (await h.spawned).pid;
    h.parentIn.write('{"id":3}\n');
    await waitFor(() => h.out().includes("\n"));
    process.kill(pid, "SIGKILL");
    // 128 + SIGKILL (9) where signals exist; Windows reports a TerminateProcess exit code instead.
    const code = await h.code;
    if (process.platform === "win32") expect(code).not.toBe(0);
    else expect(code).toBe(137);
  }, 15_000);

  test("banner: refused not-json, nothing forwarded, the reason written", async () => {
    const h = harness("banner", {
      ...DECLARED,
      [HANDSHAKE_LABEL_ENV]: "acme.banner@1.0.0",
      [HANDSHAKE_REASON_FILE_ENV]: REASON_PATH,
    });
    h.parentIn.write('{"jsonrpc":"2.0","id":1}\n');
    expect(await h.code).toBe(20);
    expect(h.stderr).toEqual(["nimbus-gateway: handshake refused for acme.banner@1.0.0: not-json"]);
    expect(h.out()).toBe("");
    expect(h.reasonWrites).toEqual([[REASON_PATH, "not-json"]]);
  }, 15_000);

  test("silent-exit: refused no-common-version, labelled `extension` when no label is set", async () => {
    const h = harness("silent-exit", DECLARED);
    expect(await h.code).toBe(20);
    expect(h.stderr).toEqual([
      "nimbus-gateway: handshake refused for extension: no-common-version",
    ]);
    // No reason-file key, so no reason file.
    expect(h.reasonWrites).toEqual([]);
  }, 15_000);

  test("relays a 2 MiB frame that followed the hello", async () => {
    const h = harness("big", DECLARED, { slowParentOut: true });
    const code = await h.code;
    // Read the moment the code resolves: the relay must have waited until the sink had written
    // every byte (the role calls process.exit right after, which would truncate the rest).
    const out = h.outBytes();
    expect(code).toBe(0);
    expect(out.length).toBe(2_097_153);
    expect(out.indexOf(0x0a)).toBe(2_097_152);
    expect(out.subarray(0, 2_097_152).every((b) => b === 0x78)).toBe(true);
  }, 15_000);

  test("stop during the wait ends at once with no survivors", async () => {
    const h = harness("ignore-eof", DECLARED);
    const pid = await (await h.spawned).pid;
    const started = Date.now();
    h.stop();
    expect(await h.code).toBe(20);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(h.stderr).toEqual([
      "nimbus-gateway: handshake refused for extension: no-common-version",
    ]);
    expect(isAlive(pid)).toBe(false);
  }, 15_000);

  test("a missing declaration exits 2 without spawning", async () => {
    const h = harness("speak", {});
    expect(await h.code).toBe(2);
    expect(h.stderr[0]).toContain(HANDSHAKE_DECLARED_ENV);
  });

  test.each([['["01"]'], ["[1]"], ["not json"], ["[]"]])(
    "a malformed declaration %p exits 2",
    async (value) => {
      const h = harness("speak", { [HANDSHAKE_DECLARED_ENV]: value });
      expect(await h.code).toBe(2);
      expect(h.stderr[0]).toContain(HANDSHAKE_DECLARED_ENV);
    },
  );

  test("no inner command exits 2", async () => {
    const code = await runHandshakeProcess([], {
      env: DECLARED,
      spawn,
      parentIn: new PassThrough(),
      parentOut: new PassThrough(),
      onStopSignal: () => {},
      writeReasonFile: () => {},
      stderr: () => {},
      timeoutMs: 2_000,
      stopBounds: BOUNDS,
    });
    expect(code).toBe(2);
  });

  test("a command that cannot be spawned is refused, not hung", async () => {
    const lines: string[] = [];
    const code = await runHandshakeProcess([join(tmpdir(), "nimbus-no-such-binary-4f1c")], {
      env: { ...process.env, ...DECLARED },
      spawn,
      parentIn: new PassThrough(),
      parentOut: new PassThrough(),
      onStopSignal: () => {},
      writeReasonFile: () => {},
      stderr: (l) => lines.push(l),
      timeoutMs: 2_000,
      stopBounds: BOUNDS,
    });
    expect(code).toBe(20);
    expect(lines).toEqual(["nimbus-gateway: handshake refused for extension: no-common-version"]);
  }, 15_000);

  test("a reason file that cannot be written does not stop the refusal", async () => {
    const lines: string[] = [];
    const code = await runHandshakeProcess([process.execPath, FIXTURE, "banner"], {
      env: { ...process.env, ...DECLARED, [HANDSHAKE_REASON_FILE_ENV]: REASON_PATH },
      spawn,
      parentIn: new PassThrough(),
      parentOut: new PassThrough(),
      onStopSignal: () => {},
      writeReasonFile: () => {
        throw new Error("EACCES");
      },
      stderr: (l) => lines.push(l),
      timeoutMs: 2_000,
      stopBounds: BOUNDS,
    });
    expect(code).toBe(20);
    expect(lines[0]).toBe("nimbus-gateway: handshake refused for extension: not-json");
  }, 15_000);
});

describe("stopChild", () => {
  test("against ignore-eof, escalates to a signal after eofGraceMs", async () => {
    const child = spawnFixture("ignore-eof");
    const pid = await watchStderr(child).pid;
    const started = Date.now();
    await stopChild(child, BOUNDS);
    expect(Date.now() - started).toBeGreaterThanOrEqual(BOUNDS.eofGraceMs - 20);
    expect(isAlive(pid)).toBe(false);
  }, 15_000);

  test("against speak, returns after the EOF alone", async () => {
    const child = spawnFixture("speak");
    await watchStderr(child).pid;
    const started = Date.now();
    // speak, given EOF before any hello, refuses and exits 20 on its own.
    const code = await stopChild(child, { eofGraceMs: 10_000, termGraceMs: 10_000 });
    expect(code).toBe(20);
    expect(Date.now() - started).toBeLessThan(9_000);
  }, 15_000);

  test("a child that has already exited returns its code at once", async () => {
    const child = spawnFixture("silent-exit");
    await new Promise((r) => child.once("exit", r));
    expect(await stopChild(child, BOUNDS)).toBe(0);
  }, 15_000);

  // POSIX only: on Windows `kill("SIGTERM")` is TerminateProcess, which a child cannot ignore, so
  // the SIGKILL step is unreachable there.
  test.skipIf(process.platform === "win32")(
    "a child that ignores SIGTERM too is killed after termGraceMs",
    async () => {
      const child = spawnFixture("ignore-term");
      const pid = await watchStderr(child).pid;
      const started = Date.now();
      const code = await stopChild(child, BOUNDS);
      expect(code).toBeNull();
      expect(child.signalCode).toBe("SIGKILL");
      expect(Date.now() - started).toBeGreaterThanOrEqual(
        BOUNDS.eofGraceMs + BOUNDS.termGraceMs - 40,
      );
      expect(isAlive(pid)).toBe(false);
    },
    15_000,
  );
});

describe("handshakeChildEnv", () => {
  test("drops the three role-only keys and undefined values, keeps the rest", () => {
    expect(
      handshakeChildEnv({
        PATH: "/bin",
        [HANDSHAKE_DECLARED_ENV]: '["1"]',
        [HANDSHAKE_LABEL_ENV]: "x",
        [HANDSHAKE_REASON_FILE_ENV]: "/r",
        UNSET: undefined,
      }),
    ).toEqual({ PATH: "/bin" });
  });
});

describe("registerStopSignals", () => {
  test.each([
    ["win32", ["SIGTERM", "SIGINT"]],
    ["linux", ["SIGTERM", "SIGINT", "SIGHUP"]],
    ["darwin", ["SIGTERM", "SIGINT", "SIGHUP"]],
  ] as const)("on %s registers %p", (platform, expected) => {
    const seen: string[] = [];
    let fired = 0;
    const handlers: (() => void)[] = [];
    registerStopSignals(
      platform,
      (signal, handler) => {
        seen.push(signal);
        handlers.push(handler);
      },
      () => {
        fired += 1;
      },
    );
    expect(seen).toEqual([...expected]);
    for (const h of handlers) h();
    expect(fired).toBe(expected.length);
  });
});

describe("writeReasonFileToDisk", () => {
  test("creates the parent directory and writes the token", () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-hs-reason-"));
    try {
      const path = join(root, "a", "b", "reason");
      writeReasonFileToDisk(path, "not-json");
      expect(readFileSync(path, "utf8")).toBe("not-json");
      if (process.platform !== "win32") {
        // The directory is the gateway's alone (POSIX mode bits; Windows has none to check).
        expect(statSync(join(root, "a", "b")).mode & 0o777).toBe(0o700);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
