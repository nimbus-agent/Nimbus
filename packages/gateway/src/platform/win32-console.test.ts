import { describe, expect, spyOn, test } from "bun:test";
import type { SpawnOptions, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";

import { extensionProcessEnv } from "../extensions/spawn-env.ts";
import { CONSOLE_HOLDER_READY } from "./console-holder-role.ts";
import { ROLE_SENTINELS } from "./runtime-layout.ts";
import {
  type ConsoleKernel,
  ensureWindowlessConsole,
  type HolderProcess,
  openConsoleKernel,
  spawnHolder,
} from "./win32-console.ts";

type KernelLog = { attached: number[]; freed: number };

/** A console state machine: no console until an attach to `holderPid` succeeds. */
function fakeKernel(opts: {
  startCount?: number;
  attachOk?: boolean;
  windowAfterAttach?: boolean;
  countAfterAttach?: number;
}): { kernel: ConsoleKernel; log: KernelLog } {
  const log: KernelLog = { attached: [], freed: 0 };
  let count = opts.startCount ?? 0;
  let window = false;
  const kernel: ConsoleKernel = {
    consoleProcessCount: () => count,
    hasConsoleWindow: () => window,
    attachConsole: (pid) => {
      log.attached.push(pid);
      if (opts.attachOk === false) return false;
      count = opts.countAfterAttach ?? 2;
      window = opts.windowAfterAttach ?? false;
      return true;
    },
    freeConsole: () => {
      log.freed += 1;
      count = 0;
      window = false;
    },
  };
  return { kernel, log };
}

type FakeHolder = HolderProcess & {
  emitter: EventEmitter;
  out: EventEmitter;
  stdinEnded: () => boolean;
  killed: () => boolean;
};

function fakeHolder(pid: number | null = 4242, withStdout = true): FakeHolder {
  const emitter = new EventEmitter();
  const out = new EventEmitter();
  let ended = false;
  let killed = false;
  const holder = {
    pid: pid ?? undefined,
    stdin: Object.assign(new EventEmitter(), {
      end: () => {
        ended = true;
      },
    }),
    stdout: withStdout ? out : null,
    once: (event: string, fn: (...a: unknown[]) => void) => {
      emitter.once(event, fn);
      return holder;
    },
    kill: () => {
      killed = true;
      return true;
    },
    emitter,
    out,
    stdinEnded: () => ended,
    killed: () => killed,
  };
  return holder as unknown as FakeHolder;
}

function run(
  kernel: ConsoleKernel,
  holder: FakeHolder,
  extra: { readyTimeoutMs?: number; platform?: NodeJS.Platform } = {},
): {
  outcome: ReturnType<typeof ensureWindowlessConsole>;
  warnings: string[];
  spawned: () => number;
} {
  const warnings: string[] = [];
  let spawned = 0;
  const outcome = ensureWindowlessConsole({
    platform: extra.platform ?? "win32",
    openKernel: () => kernel,
    spawnHolder: () => {
      spawned += 1;
      return holder;
    },
    readyTimeoutMs: extra.readyTimeoutMs ?? 5_000,
    warn: (line) => warnings.push(line),
  });
  return { outcome, warnings, spawned: () => spawned };
}

describe("ensureWindowlessConsole", () => {
  test("a broken pipe to the holder is a failed attach before it is ready, and nothing after", async () => {
    const early = fakeHolder();
    const first = run(fakeKernel({}).kernel, early);
    early.out.emit("error", new Error("EPIPE"));
    expect(await first.outcome).toBe("failed");

    const late = fakeHolder();
    const second = run(fakeKernel({}).kernel, late);
    late.out.emit("data", "ready");
    expect(await second.outcome).toBe("attached");
    // An error event with no listener is thrown by emit().
    late.out.emit("error", new Error("EPIPE"));
    (late.stdin as unknown as EventEmitter).emit("error", new Error("EPIPE"));
  });

  test.each(["linux", "darwin"] as const)("does nothing on %s", async (platform) => {
    let opened = 0;
    const outcome = await ensureWindowlessConsole({
      platform,
      openKernel: () => {
        opened += 1;
        throw new Error("must not be opened");
      },
    });
    expect(outcome).toBe("not_windows");
    expect(opened).toBe(0);
  });

  test("a gateway that already has a console starts no holder and attaches to nothing", async () => {
    const { kernel, log } = fakeKernel({ startCount: 3 });
    const holder = fakeHolder();
    const r = run(kernel, holder);
    expect(await r.outcome).toBe("has_console");
    expect(r.spawned()).toBe(0);
    expect(log.attached).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  test("a console-less gateway attaches to the holder once it is ready, then lets it go", async () => {
    const { kernel, log } = fakeKernel({});
    const holder = fakeHolder(777);
    const r = run(kernel, holder);
    // Not before the holder said ready: its console does not exist until it runs.
    await Promise.resolve();
    expect(log.attached).toEqual([]);
    holder.out.emit("data", "ready\n");
    expect(await r.outcome).toBe("attached");
    expect(log.attached).toEqual([777]);
    expect(log.freed).toBe(0);
    expect(holder.stdinEnded()).toBe(true);
    expect(holder.killed()).toBe(true);
    expect(r.warnings).toEqual([]);
  });

  test("a refused attach is a warning, and the holder is still let go", async () => {
    const { kernel, log } = fakeKernel({ attachOk: false });
    const holder = fakeHolder();
    const r = run(kernel, holder);
    holder.out.emit("data", "ready\n");
    expect(await r.outcome).toBe("failed");
    expect(log.freed).toBe(0);
    expect(holder.killed()).toBe(true);
    expect(r.warnings).toHaveLength(1);
  });

  test("a holder with no pid is never attached to", async () => {
    const { kernel, log } = fakeKernel({});
    const holder = fakeHolder(null);
    const r = run(kernel, holder);
    holder.out.emit("data", "ready\n");
    expect(await r.outcome).toBe("failed");
    expect(log.attached).toEqual([]);
  });

  test("a console that turns out to have a window is released again", async () => {
    const { kernel, log } = fakeKernel({ windowAfterAttach: true });
    const holder = fakeHolder();
    const r = run(kernel, holder);
    holder.out.emit("data", "ready\n");
    expect(await r.outcome).toBe("failed");
    expect(log.freed).toBe(1);
    expect(kernel.consoleProcessCount()).toBe(0);
    expect(r.warnings).toHaveLength(1);
  });

  test("an attach that reports success but leaves no console is released and reported", async () => {
    const { kernel, log } = fakeKernel({ countAfterAttach: 0 });
    const holder = fakeHolder();
    const r = run(kernel, holder);
    holder.out.emit("data", "ready\n");
    expect(await r.outcome).toBe("failed");
    expect(log.freed).toBe(1);
  });

  test("a holder that fails to start is a warning, at once", async () => {
    const { kernel, log } = fakeKernel({});
    const holder = fakeHolder();
    const r = run(kernel, holder);
    holder.emitter.emit("error", new Error("ENOENT"));
    expect(await r.outcome).toBe("failed");
    expect(log.attached).toEqual([]);
    expect(r.warnings[0]).toContain("ENOENT");
    expect(holder.killed()).toBe(true);
  });

  test("a holder that exits before it is ready is a warning, at once", async () => {
    const { kernel } = fakeKernel({});
    const holder = fakeHolder();
    const r = run(kernel, holder, { readyTimeoutMs: 60_000 });
    const started = Date.now();
    holder.emitter.emit("exit", 1);
    expect(await r.outcome).toBe("failed");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(r.warnings[0]).toContain("exited early");
  });

  test("a holder that never says ready is given up on after the bound, and stopped", async () => {
    const { kernel, log } = fakeKernel({});
    const holder = fakeHolder();
    const r = run(kernel, holder, { readyTimeoutMs: 20 });
    expect(await r.outcome).toBe("failed");
    expect(log.attached).toEqual([]);
    expect(holder.killed()).toBe(true);
    expect(r.warnings[0]).toContain("not ready after 20 ms");
  });

  test("a holder with no stdout cannot say ready", async () => {
    const { kernel } = fakeKernel({});
    const r = run(kernel, fakeHolder(1, false));
    expect(await r.outcome).toBe("failed");
  });

  test("a kernel that cannot be opened is a warning, never a throw", async () => {
    const warnings: string[] = [];
    const outcome = await ensureWindowlessConsole({
      platform: "win32",
      openKernel: () => {
        throw new Error("kernel32.dll: not found");
      },
      warn: (line) => warnings.push(line),
    });
    expect(outcome).toBe("failed");
    expect(warnings[0]).toContain("kernel32.dll: not found");
  });

  test("a failure that is not an Error is reported in its own words", async () => {
    const raise = (value: unknown): never => {
      throw value;
    };
    const warnings: string[] = [];
    const outcome = await ensureWindowlessConsole({
      platform: "win32",
      openKernel: () => raise("library refused"),
      warn: (line) => warnings.push(line),
    });
    expect(outcome).toBe("failed");
    expect(warnings).toEqual([
      "[gateway] no console with no window (library refused); child windows may show",
    ]);
  });

  // On Windows the call with no argument is the real thing; `win32-windowless-console.test.ts`
  // runs it there in a process of its own, so that this runner's console is left alone.
  test.skipIf(process.platform === "win32")(
    "with no argument, off Windows, it does nothing",
    async () => {
      expect(await ensureWindowlessConsole()).toBe("not_windows");
    },
  );

  test("a holder that throws while being let go does not turn success into failure", async () => {
    const { kernel } = fakeKernel({});
    const holder = fakeHolder();
    holder.kill = () => {
      throw new Error("already gone");
    };
    const r = run(kernel, holder);
    holder.out.emit("data", "ready\n");
    expect(await r.outcome).toBe("attached");
  });
});

describe("spawnHolder", () => {
  test("starts this executable in the holder role, hidden, with no inherited stream", () => {
    const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = [];
    const holder = fakeHolder();
    const got = spawnHolder(((command: string, args: readonly string[], options: SpawnOptions) => {
      calls.push({ command, args, options });
      return holder;
    }) as unknown as typeof spawn);
    expect(got).toBe(holder);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe(process.execPath);
    expect(calls[0]?.args.at(-1)).toBe(ROLE_SENTINELS.consoleHolder);
    expect(calls[0]?.options.stdio).toEqual(["pipe", "pipe", "ignore"]);
    expect(calls[0]?.options.windowsHide).toBe(true);
    // The scoped environment, never the gateway's own.
    expect(calls[0]?.options.env).toEqual(extensionProcessEnv({}));
  });
});

describe("the real holder", () => {
  // The production launch, through the real entry: `index.ts` dispatches the role, the role says
  // ready, and the process ends with 0 once its stdin is closed. No stream is inherited, so on
  // Windows it has a console with no window.
  test("says ready and exits 0 when its stdin is closed", async () => {
    const holder = spawnHolder();
    try {
      expect(typeof holder.pid).toBe("number");
      const [first] = (await once(holder.stdout as NonNullable<typeof holder.stdout>, "data")) as [
        Buffer,
      ];
      expect(first.toString("utf8")).toBe(CONSOLE_HOLDER_READY);
      const exited = once(holder as unknown as EventEmitter, "exit") as Promise<[number | null]>;
      holder.stdin?.end();
      const [code] = await exited;
      expect(code).toBe(0);
    } finally {
      holder.kill();
    }
  }, 60_000);
});

describe("the default warning", () => {
  test("is one line on stderr", async () => {
    const write = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const outcome = await ensureWindowlessConsole({
        platform: "win32",
        openKernel: () => {
          throw new Error("no kernel");
        },
      });
      expect(outcome).toBe("failed");
      expect(write).toHaveBeenCalledTimes(1);
      expect(String(write.mock.calls[0]?.[0])).toMatch(/^\[gateway\] .*no kernel.*\n$/);
    } finally {
      write.mockRestore();
    }
  });
});

describe("openConsoleKernel", () => {
  test("with the real loader it binds on Windows and throws everywhere else", () => {
    if (process.platform === "win32") {
      // Read-only: how many processes share this runner's console (0 when it has none).
      expect(openConsoleKernel().consoleProcessCount()).toBeGreaterThanOrEqual(0);
    } else {
      expect(() => openConsoleKernel()).toThrow();
    }
  });

  test("binds the four console calls of kernel32.dll and maps their results", () => {
    const calls: string[] = [];
    let window: number | bigint = 0n;
    const kernel = openConsoleKernel((name, symbols) => {
      calls.push(`${name}:${Object.keys(symbols).sort().join(",")}`);
      return {
        symbols: {
          GetConsoleProcessList: ((_list: unknown, count: number) => {
            calls.push(`list:${String(count)}`);
            return 2;
          }) as never,
          GetConsoleWindow: (() => window) as never,
          AttachConsole: ((pid: number) => (pid === 9 ? 1 : 0)) as never,
          FreeConsole: (() => {
            calls.push("free");
            return 1;
          }) as never,
        },
      };
    });
    expect(calls[0]).toBe(
      "kernel32.dll:AttachConsole,FreeConsole,GetConsoleProcessList,GetConsoleWindow",
    );
    expect(kernel.consoleProcessCount()).toBe(2);
    expect(calls).toContain("list:8");
    expect(kernel.hasConsoleWindow()).toBe(false);
    window = 66_000;
    expect(kernel.hasConsoleWindow()).toBe(true);
    expect(kernel.attachConsole(9)).toBe(true);
    expect(kernel.attachConsole(10)).toBe(false);
    kernel.freeConsole();
    expect(calls).toContain("free");
  });
});
