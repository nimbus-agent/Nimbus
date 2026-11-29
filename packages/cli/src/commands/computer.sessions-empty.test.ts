import { describe, expect, test } from "bun:test";

import { runComputer } from "./computer.ts";

describe("nimbus computer sessions with no sessions", () => {
  test("prints a line instead of nothing, and does not refuse", async () => {
    const out: string[] = [];
    const codes: number[] = [];
    await runComputer(["sessions"], {
      runWithClient: async (fn: (c: unknown) => Promise<unknown>) =>
        fn({ onNotification: () => {}, call: async () => ({ sessions: [] }) }),
      ask: async () => true,
      sink: { out: (s: string) => out.push(s), err: () => {} },
      setExitCode: (c: number) => codes.push(c),
      sleep: async () => {},
    } as never);
    expect(out).toEqual(["No computer-use sessions.\n"]);
    expect(codes).toEqual([]);
  });
});
