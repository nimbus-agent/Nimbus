import { describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endGroupWithChild } from "./process-group.ts";

const SLEEPER = "setTimeout(() => {}, 30_000)";

/** A child that leads its own group, as the macOS runner starts one. */
function start(script: string): ChildProcess {
  return spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/** Starts a second process that shares the output, prints its pid and exits. */
const leaves = (detached: boolean): string =>
  `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(SLEEPER)}], { detached: ${detached}, stdio: ["ignore", "inherit", "ignore"] });
   c.unref(); console.log(c.pid); process.exit(0);`;

/** The child's whole output, once `close` says that nobody holds it any more. */
function untilClose(child: ChildProcess): Promise<string> {
  return new Promise((resolve) => {
    let out = "";
    child.stdout?.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    child.once("close", () => resolve(out));
  });
}

test("a child that never started is only cleaned up after", async () => {
  const child = spawn(join(tmpdir(), "nimbus-no-such-binary"), [], { stdio: "ignore" });
  const failed = new Promise((resolve) => child.once("error", resolve));
  let cleaned = 0;
  endGroupWithChild(child, () => {
    cleaned += 1;
  });
  expect(cleaned).toBe(1);
  await failed;
});

describe.skipIf(process.platform === "win32")("endGroupWithChild", () => {
  test("a process the child left behind ends with it", async () => {
    const child = start(leaves(false));
    let cleaned = 0;
    endGroupWithChild(child, () => {
      cleaned += 1;
    });
    expect(Number(await untilClose(child))).toBeGreaterThan(0);
    // The output reached its end by itself, so nobody holds it: the second process is gone.
    expect(child.stdout?.readableEnded).toBe(true);
    expect(cleaned).toBe(1);
  }, 20_000);

  test("a process in a session of its own lives on, but does not hold up the child's `close`", async () => {
    const child = start(leaves(true));
    endGroupWithChild(child, () => undefined);
    const left = Number(await untilClose(child));
    expect(child.exitCode).toBe(0);
    expect(process.kill(left, 0)).toBe(true);
    process.kill(left, "SIGKILL");
  }, 20_000);

  test("the group ends when this process does", async () => {
    const before = process.listeners("exit");
    const child = start(SLEEPER);
    const closed = untilClose(child);
    let cleaned = 0;
    endGroupWithChild(child, () => {
      cleaned += 1;
    });
    const added = process.listeners("exit").filter((l) => !before.includes(l));
    expect(added).toHaveLength(1);
    (added[0] as () => void)();
    expect(cleaned).toBe(1);
    await closed;
    expect(child.signalCode).toBe("SIGKILL");
    expect(process.listeners("exit")).toEqual(before);
  }, 20_000);
});
