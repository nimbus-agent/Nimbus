import { describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";

import {
  CONSOLE_HOLDER_READY,
  type ConsoleHolderIo,
  runConsoleHolderRole,
} from "./console-holder-role.ts";

function fakeIo(maxLifeMs = 60_000): {
  io: ConsoleHolderIo;
  stdin: EventEmitter;
  written: string[];
  resumed: () => boolean;
} {
  const stdin = new EventEmitter();
  let resumed = false;
  const written: string[] = [];
  const io: ConsoleHolderIo = {
    stdin: Object.assign(stdin, {
      resume: () => {
        resumed = true;
        return stdin;
      },
    }) as unknown as ConsoleHolderIo["stdin"],
    write: (text) => written.push(text),
    maxLifeMs,
  };
  return { io, stdin, written, resumed: () => resumed };
}

async function settled(p: Promise<void>): Promise<boolean> {
  let done = false;
  void p.then(() => {
    done = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  return done;
}

describe("the console holder role", () => {
  test("says ready, reads stdin, and stays until stdin closes", async () => {
    const { io, stdin, written, resumed } = fakeIo();
    const run = runConsoleHolderRole(io);
    expect(written).toEqual([CONSOLE_HOLDER_READY]);
    expect(resumed()).toBe(true);
    expect(await settled(run)).toBe(false);
    stdin.emit("end");
    await run;
  });

  test.each(["close", "error"])("leaves on stdin %s too", async (event) => {
    const { io, stdin } = fakeIo();
    const run = runConsoleHolderRole(io);
    stdin.emit(event, new Error("gone"));
    await run;
  });

  test("leaves by itself after its bound when the parent never closes stdin", async () => {
    const { io } = fakeIo(20);
    const started = Date.now();
    await runConsoleHolderRole(io);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });

  test("with no argument it uses the process's own streams, as index.ts runs it", async () => {
    // The runner's real stdin is watched through spies and never read, resumed or ended.
    const handlers = new Map<string, () => void>();
    const write = spyOn(process.stdout, "write").mockImplementation(() => true);
    const once = spyOn(process.stdin, "once").mockImplementation(((
      event: string,
      handler: () => void,
    ) => {
      handlers.set(event, handler);
      return process.stdin;
    }) as typeof process.stdin.once);
    const resume = spyOn(process.stdin, "resume").mockImplementation(() => process.stdin);
    try {
      const run = runConsoleHolderRole();
      expect(write).toHaveBeenCalledWith(CONSOLE_HOLDER_READY);
      expect(resume).toHaveBeenCalledTimes(1);
      expect([...handlers.keys()].sort((x, y) => x.localeCompare(y))).toEqual([
        "close",
        "end",
        "error",
      ]);
      expect(await settled(run)).toBe(false);
      handlers.get("end")?.();
      await run;
    } finally {
      write.mockRestore();
      once.mockRestore();
      resume.mockRestore();
    }
  });
});
