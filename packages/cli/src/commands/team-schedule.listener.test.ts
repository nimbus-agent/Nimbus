import { describe, expect, spyOn, test } from "bun:test";
import type { IPCClient } from "../ipc-client/index.ts";
import { registerScheduleListener } from "./team-schedule.ts";

type Handler = (params: unknown) => void;

function listening(prompt: (opts: { message: string }) => Promise<boolean>) {
  const answers: unknown[] = [];
  let handler: Handler = () => {};
  const client = {
    onNotification: (_method: string, h: Handler): void => {
      handler = h;
    },
    call: async (_method: string, params: unknown): Promise<unknown> => {
      answers.push(params);
      return {};
    },
  };
  registerScheduleListener(client as unknown as IPCClient, prompt);
  return { answers, ask: (requestId: string) => handler({ requestId, peerId: "p" }) };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("registerScheduleListener", () => {
  test("asks one question at a time, so one keypress cannot answer two", async () => {
    const open: Array<(v: boolean) => void> = [];
    const { answers, ask } = listening(() => new Promise<boolean>((resolve) => open.push(resolve)));
    ask("first");
    ask("second");
    await settle();
    expect(open).toHaveLength(1);
    open[0]?.(true);
    await settle();
    expect(open).toHaveLength(2);
    open[1]?.(false);
    await settle();
    expect(answers).toEqual([
      { requestId: "first", approved: true, answerSource: "human" },
      { requestId: "second", approved: false, answerSource: "human" },
    ]);
  });

  test("a prompt that fails is reported and does not stop the next request", async () => {
    const written: string[] = [];
    const err = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      let calls = 0;
      const { answers, ask } = listening(async () => {
        calls += 1;
        if (calls === 1) throw new Error("no terminal");
        return true;
      });
      ask("first");
      ask("second");
      await settle();
      expect(written.join("")).toContain("Error handling a scheduling request: no terminal");
      expect(answers).toEqual([{ requestId: "second", approved: true, answerSource: "human" }]);
    } finally {
      err.mockRestore();
    }
  });
});
