import { describe, expect, test } from "bun:test";
import type { IPCClient } from "../ipc-client/index.ts";
import type { RunTool } from "../lib/run-git.ts";
import {
  CHECK_FAILED_LINE,
  checkStagedWithClient,
  printable,
  runCheckStaged,
  showWithClient,
} from "./guard-staged.ts";

/** A client that answers `guard.checkStaged` with `replies` in order, and records every method. */
function client(replies: readonly unknown[]) {
  const methods: string[] = [];
  let at = 0;
  const call = async (method: string) => {
    methods.push(method);
    if (method !== "guard.checkStaged") return { allowed: true };
    const reply = replies[at++];
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { methods, c: { call } as unknown as Pick<IPCClient, "call"> };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

const clean = (checkId: string) => ({ checkId, matches: [], total: 0 });

describe("check-staged fails closed", () => {
  test("a reply for another check stops the run before anything is consumed", async () => {
    // Too much for one request, so the lines go in several.
    const added = Array.from({ length: 20 }, (_, i) => ({
      file: "big.txt",
      line: i + 1,
      text: "x".repeat(30_000),
    }));
    const g = client([clean("a"), clean("b"), clean("b"), clean("b")]);
    await expect(checkStagedWithClient(g.c, "/r/.git", added, io().io, true)).rejects.toThrow(
      "the gateway answered for another check",
    );
    expect(g.methods).toEqual(["session.declareKind", "guard.checkStaged", "guard.checkStaged"]);
  });

  test("a staged diff git cannot read blocks the commit without asking the gateway", async () => {
    const run: RunTool = async () => ({
      code: 128,
      stdout: "",
      stdoutBytes: new Uint8Array(),
      stderr: "fatal: not a repository",
    });
    const t = io();
    let connected = false;
    const code = await runCheckStaged(
      "/nowhere",
      {
        run,
        io: t.io,
        startCommand: "nimbus start",
        withIpc: async () => {
          connected = true;
          throw new Error("unused");
        },
      },
      true,
    );
    expect(code).toBe(1);
    expect(connected).toBe(false);
    expect(t.err.join("")).toContain(CHECK_FAILED_LINE);
  });
});

describe("guard output", () => {
  test("delete and C1 control characters cannot reach the terminal", () => {
    expect(printable("a\u007fb\u009bc\u0085d é")).toBe("a?b?c?d é");
  });

  test("show reports only an unknown item as unknown", async () => {
    const refusing = (message: string) =>
      ({
        call: async () => {
          throw new Error(message);
        },
      }) as unknown as Pick<IPCClient, "call">;
    const t = io();
    expect(await showWithClient(refusing("ERR_GUARD_UNKNOWN_ITEM: x"), "z:1", t.io)).toBe(1);
    expect(t.err.join("")).toBe("nimbus guard: no item z:1 in the index\n");
    await expect(showWithClient(refusing("ERR_METHOD_NOT_ALLOWED"), "z:1", t.io)).rejects.toThrow(
      "ERR_METHOD_NOT_ALLOWED",
    );
    await expect(showWithClient(refusing("ERR_GUARD_UNAVAILABLE: x"), "z:1", t.io)).rejects.toThrow(
      "ERR_GUARD_UNAVAILABLE",
    );
  });
});
