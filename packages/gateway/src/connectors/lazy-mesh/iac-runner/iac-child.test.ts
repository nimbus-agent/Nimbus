import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";

import {
  callChildTool,
  type IacChild,
  iacChildFromProcess,
  type LiveIacChild,
  STOP_GRACE_MS,
  STOP_KILL_WAIT_MS,
  stopChildren,
} from "./iac-child.ts";

/** A child the test drives by hand: it records what it was sent and how it was ended. */
function scripted() {
  const sent: string[] = [];
  const ends: string[] = [];
  let line: (l: string) => void = () => undefined;
  let exit: (code: number | null) => void = () => undefined;
  const child: IacChild = {
    send: (l) => void sent.push(l),
    onLine: (cb) => {
      line = cb;
    },
    onExit: (cb) => {
      exit = cb;
    },
    kill: (force) => void ends.push(force ? "kill" : "term"),
    closeInput: () => void ends.push("close"),
  };
  return { child, sent, ends, line: (l: string) => line(l), exit: () => exit(0) };
}

/** Timers that fire when the test says so, told apart by their length. */
function handTimers() {
  const waiting = new Map<number, () => void>();
  const timers = {
    set: ((fn: () => void, ms: number) => {
      waiting.set(ms, fn);
      return ms;
    }) as unknown as typeof setTimeout,
    clear: ((ms: number) => void waiting.delete(ms)) as unknown as typeof clearTimeout,
  };
  const fire = (ms: number): void => {
    const fn = waiting.get(ms);
    waiting.delete(ms);
    fn?.();
  };
  return { timers, fire, waiting: () => [...waiting.keys()] };
}

/** Lets the call's own promise chain run up to its next request. */
const settle = (): Promise<void> => Bun.sleep(0);

describe("callChildTool", () => {
  test("ignores stdout that is not a reply, then answers with the tool's result", async () => {
    const c = scripted();
    const { result, exited } = callChildTool(c.child, "iac_plan", {}, 60_000, "too slow");
    for (const noise of ["not json", "7", "null", '{"method":"log"}', '{"id":99}']) c.line(noise);
    c.line('{"id":1,"result":{}}');
    await settle();
    c.line('{"id":2,"result":{"ok":true}}');
    expect(await result).toEqual({ ok: true });
    c.exit();
    await exited;
    expect(c.ends).toEqual(["close", "term"]);
  });

  test("an error reply rejects the call without repeating the child's text", async () => {
    const c = scripted();
    const { result } = callChildTool(c.child, "iac_plan", {}, 60_000, "too slow");
    c.line('{"id":1,"error":{"message":"secret detail"}}');
    await expect(result).rejects.toThrow("iac: the connector reported an error");
    c.exit();
  });

  test("a child that exits before answering rejects the call", async () => {
    const c = scripted();
    const { result, exited } = callChildTool(c.child, "iac_plan", {}, 60_000, "too slow");
    c.exit();
    await expect(result).rejects.toThrow("iac: the connector exited before it answered");
    await exited;
  });

  test("on an expired budget the child may finish inside its grace; only then is it ended", async () => {
    const c = scripted();
    const t = handTimers();
    const { result, exited } = callChildTool(c.child, "t", {}, 1_000, "too slow", t.timers, 60_000);
    t.fire(1_000);
    await expect(result).rejects.toThrow("too slow");
    // A sandbox ends hard on SIGTERM, an apply inside it too: nothing is sent before the grace is over.
    expect(c.ends).toEqual(["close"]);
    t.fire(60_000);
    expect(c.ends).toEqual(["close", "term"]);
    t.fire(3_000);
    expect(c.ends).toEqual(["close", "term", "kill"]);
    c.exit();
    await exited;
  });

  test("a child that finishes inside its grace is never signalled", async () => {
    const c = scripted();
    const t = handTimers();
    const { result, exited } = callChildTool(c.child, "t", {}, 1_000, "too slow", t.timers, 60_000);
    t.fire(1_000);
    await expect(result).rejects.toThrow("too slow");
    c.exit();
    await exited;
    expect(t.waiting()).toEqual([]);
    expect(c.ends).toEqual(["close"]);
  });
});

describe("iacChildFromProcess", () => {
  test("a child that never started counts as exited, for a listener that comes late too", () => {
    const proc = Object.assign(new EventEmitter(), {
      pid: undefined,
      exitCode: null,
    }) as unknown as ChildProcess;
    const child = iacChildFromProcess(proc);
    const codes: Array<number | null> = [];
    child.onExit((code) => codes.push(code));
    proc.emit("error", new Error("spawn failed"));
    proc.emit("close", 1);
    child.onExit((code) => codes.push(code));
    expect(codes).toEqual([null, null]);
    expect(child.pid).toBeUndefined();
    // No pipes and no `kill`: each of these must be harmless.
    child.send("{}");
    child.onLine(() => undefined);
    child.kill(false);
    child.closeInput();
  });
});

describe("stopChildren", () => {
  test("a child that finishes inside the grace is not signalled, with the default waits", async () => {
    const c = scripted();
    const live: LiveIacChild[] = [{ child: c.child, exited: Promise.resolve() }];
    await stopChildren(live);
    expect(c.ends).toEqual(["close"]);
  });

  test("a child that ends on SIGTERM is not killed", async () => {
    const c = scripted();
    let gone: () => void = () => undefined;
    const exited = new Promise<void>((resolve) => {
      gone = resolve;
    });
    const kill = c.child.kill;
    const child: IacChild = {
      ...c.child,
      kill: (force) => {
        kill(force);
        gone();
      },
    };
    await stopChildren([{ child, exited }], 1);
    expect(c.ends).toEqual(["close", "term"]);
  });

  test("the default waits end before `nimbus stop` gives up on the gateway (10 s)", () => {
    expect(STOP_GRACE_MS + 2 * STOP_KILL_WAIT_MS).toBeLessThan(9_000);
  });

  test("a child that will not exit is killed, and the stop still returns", async () => {
    const c = scripted();
    await stopChildren([{ child: c.child, exited: new Promise<void>(() => undefined) }], 1, 1);
    expect(c.ends).toEqual(["close", "term", "kill"]);
  });
});
