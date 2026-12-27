import { describe, expect, test } from "bun:test";
import { execFile, spawn } from "node:child_process";

import { deferEarlyExit } from "./macos-spawn-exit.ts";

type ExitListener = (...args: unknown[]) => void;
type Options = { cmd?: string[]; cwd?: string; onExit?: ExitListener };

const EXIT_ARGS = [{ pid: 1 }, 0, null, undefined];

/** A `Bun.spawn` that reports the exit while it is still running, or when the test says so. */
function fakeSpawn(report: "during" | "later") {
  const calls: unknown[][] = [];
  let exit = (): void => {};
  const spawnLike = (...args: unknown[]): { exited: Promise<number> } => {
    calls.push(args);
    const options = (Array.isArray(args[0]) ? args[1] : args[0]) as Options | undefined;
    exit = () => options?.onExit?.(...EXIT_ARGS);
    if (report === "during") exit();
    return { exited: Promise.resolve(0) };
  };
  return { spawnLike, calls, exit: () => exit() };
}

const afterImmediates = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const FORMS: ReadonlyArray<[string, (onExit: ExitListener) => unknown[]]> = [
  ["spawn(cmd, options)", (onExit) => [["tool"], { cwd: "here", onExit }]],
  ["spawn(options)", (onExit) => [{ cmd: ["tool"], cwd: "here", onExit }]],
];

describe("deferEarlyExit", () => {
  for (const [form, argsFor] of FORMS) {
    test(`${form}: an exit reported during the call arrives after it, once`, async () => {
      const order: string[] = [];
      const received: unknown[][] = [];
      const fake = fakeSpawn("during");

      const child = deferEarlyExit(fake.spawnLike)(
        ...argsFor((...args) => {
          order.push("onExit");
          received.push(args);
        }),
      );
      order.push("returned");
      await child.exited;
      order.push("exited");
      await afterImmediates();

      expect(order).toEqual(["returned", "exited", "onExit"]);
      expect(received).toEqual([EXIT_ARGS]);
    });

    test(`${form}: a later exit passes straight through`, () => {
      let exits = 0;
      const fake = fakeSpawn("later");

      deferEarlyExit(fake.spawnLike)(...argsFor(() => exits++));
      expect(exits).toBe(0);
      fake.exit();

      expect(exits).toBe(1);
    });

    test(`${form}: the other options reach spawn`, () => {
      const fake = fakeSpawn("later");

      deferEarlyExit(fake.spawnLike)(...argsFor(() => {}));

      expect(JSON.stringify(fake.calls[0])).toContain('"cwd":"here"');
    });
  }

  test("a call without onExit is untouched", () => {
    const fake = fakeSpawn("during");
    const wrapped = deferEarlyExit(fake.spawnLike);
    const cmd = ["tool"];
    const options = { cwd: "here" };

    wrapped(cmd, options);
    wrapped(cmd);

    expect(fake.calls[0]?.[0]).toBe(cmd);
    expect(fake.calls[0]?.[1]).toBe(options);
    expect(fake.calls[1]).toEqual([cmd]);
  });

  test("node:child_process still reports a child's end through the wrapper", async () => {
    const original = Bun.spawn;
    const wrapped = deferEarlyExit(original);
    let calls = 0;
    Reflect.set(Bun, "spawn", (...args: unknown[]) => {
      calls++;
      return Reflect.apply(wrapped, Bun, args);
    });
    try {
      const code = await new Promise((resolve) => {
        spawn(process.execPath, ["-e", "0"], { stdio: "ignore" }).on("close", resolve);
      });
      const out = await new Promise((resolve, reject) => {
        execFile(process.execPath, ["-e", "process.stdout.write('ok')"], (error, stdout) =>
          error === null ? resolve(stdout) : reject(error),
        );
      });

      expect(code).toBe(0);
      expect(out).toBe("ok");
      expect(calls).toBe(2);
    } finally {
      Reflect.set(Bun, "spawn", original);
    }
  });
});
