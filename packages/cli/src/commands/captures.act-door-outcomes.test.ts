import { describe, expect, test } from "bun:test";
import { parseAcceptResult, runCapturesWith } from "./captures.ts";

describe("captures accept — act door", () => {
  const TTY = { stdin: true, stdout: true };
  const ACTION = { kind: "action", payload: { actionType: "slack.message.post" } };

  test.each([
    ["ERR_ACTION_TIMEOUT"],
    ["ERR_ACTION_DISPATCH"],
    ["ERR_ACTION_INTERRUPTED"],
    ["ERR_SOMETHING_NEW"],
  ])("failed %s says it may or may not have reached the service", async (errorCode) => {
    const out: string[] = [];
    const c = {
      call: (m: string) =>
        Promise.resolve(
          m === "approvals.approve" ? { id: "cap_1", state: "failed", errorCode } : ACTION,
        ),
    };
    await runCapturesWith(
      c as never,
      { verb: "accept", id: "cap_1", json: false },
      { out: (s) => out.push(s), err: (s) => out.push(s) },
      TTY,
    );
    expect(out.join("")).toBe(
      `[failed] ${errorCode} — the action may or may not have reached slack\n`,
    );
  });

  test.each([
    [{ id: "cap_1", state: "executed", outcomeRef: "https://x/1" }, 0, "[ok] executed"],
    [{ id: "cap_1", state: "executed" }, 0, "the service gave no link"],
    [{ id: "cap_1", state: "rejected" }, 1, "[rejected] not executed — you declined the approval"],
    [
      { id: "cap_1", state: "failed", errorCode: "ERR_ACTION_TIMEOUT" },
      1,
      "may or may not have reached",
    ],
    [
      { id: "cap_1", state: "failed", errorCode: "ERR_ACTION_TOOL_NOT_FOUND" },
      1,
      "[failed] ERR_ACTION_TOOL_NOT_FOUND",
    ],
  ])("result %p → exit %d, says %p", async (raw, exit, text) => {
    const out: string[] = [];
    const c = { call: (m: string) => Promise.resolve(m === "approvals.approve" ? raw : ACTION) };
    const code = await runCapturesWith(
      c as never,
      { verb: "accept", id: "cap_1", json: false },
      { out: (s) => out.push(s), err: (s) => out.push(s) },
      TTY,
    );
    expect(code).toBe(exit);
    expect(out.join("")).toContain(text);
  });

  test("executed names the action type and the outcome reference", async () => {
    const out: string[] = [];
    const c = {
      call: (m: string) =>
        Promise.resolve(
          m === "approvals.approve"
            ? { id: "cap_1", state: "executed", outcomeRef: "https://x/1" }
            : ACTION,
        ),
    };
    await runCapturesWith(
      c as never,
      { verb: "accept", id: "cap_1", json: false },
      { out: (s) => out.push(s), err: (s) => out.push(s) },
      TTY,
    );
    expect(out.join("")).toBe("[ok] executed slack.message.post (https://x/1)\n");
  });

  test("an ambiguous failure names the service", async () => {
    const out: string[] = [];
    const c = {
      call: (m: string) =>
        Promise.resolve(
          m === "approvals.approve"
            ? { id: "cap_1", state: "failed", errorCode: "ERR_ACTION_DISPATCH" }
            : ACTION,
        ),
    };
    await runCapturesWith(
      c as never,
      { verb: "accept", id: "cap_1", json: false },
      { out: (s) => out.push(s), err: (s) => out.push(s) },
      TTY,
    );
    expect(out.join("")).toBe(
      "[failed] ERR_ACTION_DISPATCH — the action may or may not have reached slack\n",
    );
  });

  test("failed ERR_ACTION_TOOL_NOT_FOUND does NOT claim it may have reached the service", async () => {
    const out: string[] = [];
    const c = {
      call: (m: string) =>
        Promise.resolve(
          m === "approvals.approve"
            ? { id: "cap_1", state: "failed", errorCode: "ERR_ACTION_TOOL_NOT_FOUND" }
            : ACTION,
        ),
    };
    await runCapturesWith(
      c as never,
      { verb: "accept", id: "cap_1", json: false },
      { out: (s) => out.push(s), err: (s) => out.push(s) },
      TTY,
    );
    expect(out.join("")).not.toContain("may or may not");
  });

  test("--json prints the raw action result with the same exit code", async () => {
    const out: string[] = [];
    const raw = { id: "cap_1", state: "rejected" };
    const c = { call: (m: string) => Promise.resolve(m === "approvals.approve" ? raw : ACTION) };
    const code = await runCapturesWith(
      c as never,
      { verb: "accept", id: "cap_1", json: true },
      { out: (s) => out.push(s), err: (s) => out.push(s) },
      TTY,
    );
    expect(code).toBe(1);
    expect(JSON.parse(out.join(""))).toEqual(raw);
  });

  test("a malformed result still errors", async () => {
    const c = { call: () => Promise.resolve({ state: "weird" }) };
    expect(
      await runCapturesWith(
        c as never,
        { verb: "accept", id: "cap_1", json: false },
        { out: () => {}, err: () => {} },
      ),
    ).toBe(1);
  });

  test("parseAcceptResult: failed without a code and executed with a non-string ref", () => {
    expect(() => parseAcceptResult({ state: "failed" })).toThrow("malformed");
    expect(parseAcceptResult({ state: "executed", outcomeRef: 5 })).toEqual({ state: "executed" });
  });

  test.each([
    [
      "already swept to expired",
      "ERR_CAPTURE_STATE: capture cap_1 is expired; only a proposed action can be accepted",
    ],
    [
      "due but unswept",
      "ERR_CAPTURE_EXPIRED: capture cap_1 expired; ask the agent to propose it again",
    ],
  ])(
    "an expired action (%s) prints the gateway's refusal naming the state, exit 1",
    async (_n, msg) => {
      const err: string[] = [];
      const c = {
        call: (m: string) =>
          m === "approvals.approve" ? Promise.reject(new Error(msg)) : Promise.resolve(ACTION),
      };
      expect(
        await runCapturesWith(
          c as never,
          { verb: "accept", id: "cap_1", json: false },
          { out: () => {}, err: (s) => err.push(s) },
          TTY,
        ),
      ).toBe(1);
      expect(err.join("")).toBe(`${msg}\n`);
    },
  );
});
