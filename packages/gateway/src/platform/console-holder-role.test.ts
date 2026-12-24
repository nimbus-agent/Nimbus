import { describe, expect, test } from "bun:test";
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
});
