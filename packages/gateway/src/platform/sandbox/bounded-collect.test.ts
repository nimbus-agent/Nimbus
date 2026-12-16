import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { FakeChild } from "../../connectors/lazy-mesh/iac-cost-runner.test-helpers.ts";
import { collect } from "./bounded-collect.ts";

const BOUNDS = { timeoutMs: 1_000, killGraceMs: 1_000, maxStdoutBytes: 32 };

function asChild(c: FakeChild): ChildProcess {
  return c as unknown as ChildProcess;
}

describe("collect", () => {
  test("returns the exit code and stdout; stderr is drained, not returned", async () => {
    const c = new FakeChild();
    const p = collect(asChild(c), BOUNDS);
    c.finish(0, "out", "err");
    expect(await p).toEqual({ code: 0, stdout: "out" });
  });

  test("stdout over the cap is SIGKILL and an overflow, with nothing past the cap kept", async () => {
    const c = new FakeChild();
    c.onKill = () => c.finish(null);
    const p = collect(asChild(c), BOUNDS);
    c.stdout.write("a".repeat(16));
    c.stdout.write("b".repeat(17));
    const o = await p;
    expect(o).toEqual({ code: null, stdout: "a".repeat(16), failure: "overflow" });
    expect(c.signals).toEqual(["SIGKILL"]);
  });

  test("a timeout is SIGTERM, then SIGKILL once the grace runs out", async () => {
    const c = new FakeChild();
    c.onKill = (s) => {
      if (s === "SIGKILL") c.finish(null);
    };
    const o = await collect(asChild(c), { ...BOUNDS, timeoutMs: 10, killGraceMs: 10 });
    expect(o.failure).toBe("timeout");
    expect(c.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("a child that exits on SIGTERM gets no SIGKILL", async () => {
    const c = new FakeChild();
    c.onKill = () => c.finish(143);
    const o = await collect(asChild(c), { ...BOUNDS, timeoutMs: 10, killGraceMs: 30 });
    await new Promise((r) => setTimeout(r, 50));
    expect(o).toEqual({ code: 143, stdout: "", failure: "timeout" });
    expect(c.signals).toEqual(["SIGTERM"]);
  });

  test("after an overflow, later stdout is ignored and the timer does not signal again", async () => {
    const c = new FakeChild();
    const p = collect(asChild(c), { ...BOUNDS, timeoutMs: 10 });
    c.stdout.write("a".repeat(40));
    c.stdout.write("b");
    await new Promise((r) => setTimeout(r, 30));
    c.finish(null);
    expect(await p).toEqual({ code: null, stdout: "", failure: "overflow" });
    expect(c.signals).toEqual(["SIGKILL"]);
  });

  test("an error after a timeout keeps the timeout, and only the first settle counts", async () => {
    const c = new FakeChild();
    c.onKill = () => {
      c.emit("error", new Error("kill failed"));
      c.emit("close", 1);
    };
    const o = await collect(asChild(c), { ...BOUNDS, timeoutMs: 10 });
    expect(o).toEqual({ code: null, stdout: "", failure: "timeout" });
  });

  test("a child without stdout or stderr pipes still settles", async () => {
    const c = new FakeChild();
    const bare = Object.assign(Object.create(c) as FakeChild, { stdout: null, stderr: null });
    const p = collect(asChild(bare), BOUNDS);
    c.emit("close", 0);
    expect(await p).toEqual({ code: 0, stdout: "" });
  });

  test("a spawn error is a spawn failure", async () => {
    const c = new FakeChild();
    const p = collect(asChild(c), BOUNDS);
    c.emit("error", new Error("ENOENT"));
    expect(await p).toEqual({ code: null, stdout: "", failure: "spawn" });
  });
});
