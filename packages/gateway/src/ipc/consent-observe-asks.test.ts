// Phase 12 slice 5: `observeAsks` tells its observer each time a prompt is put to the owner, before it
// is asked, and passes every answer and call through unchanged.
import { describe, expect, test } from "bun:test";

import { type ConsentCoordinator, observeAsks } from "./consent.ts";

function inner(log: string[]): ConsentCoordinator {
  return {
    requestConsent: async () => {
      log.push("asked");
      return { approved: true, answerSource: "human" };
    },
    requestConfirmedConsent: async (_c, p) => {
      log.push("confirm asked");
      return { approved: false, typed: p.confirmText, answerSource: "human" };
    },
    rejectAllPending: (message) => {
      log.push(`reject ${message}`);
    },
    pendingCount: () => 3,
  };
}

describe("observeAsks", () => {
  test("tells the observer before each prompt, on both requests, and changes no answer", async () => {
    const log: string[] = [];
    const c = observeAsks(inner(log), () => log.push("observed"));
    expect(await c.requestConsent("c1", { requestId: "r1", prompt: "p" })).toEqual({
      approved: true,
      answerSource: "human",
    });
    expect(
      await c.requestConfirmedConsent("c1", { requestId: "r2", prompt: "p", confirmText: "yes" }),
    ).toEqual({ approved: false, typed: "yes", answerSource: "human" });
    expect(log).toEqual(["observed", "asked", "observed", "confirm asked"]);
  });

  test("passes rejectAllPending and pendingCount through without telling the observer", () => {
    const log: string[] = [];
    const c = observeAsks(inner(log), () => log.push("observed"));
    c.rejectAllPending("bye", "shutdown");
    expect(c.pendingCount()).toBe(3);
    expect(log).toEqual(["reject bye"]);
  });
});
