import { afterEach, describe, expect, test } from "bun:test";
import { delegatedApprovalBroker } from "./delegated-approval-broker.ts";

/** How a question ends is the shared broker's (`util/consent-broker.end.test.ts`); here: what it says. */
describe("delegatedApprovalBroker", () => {
  afterEach(() => {
    delegatedApprovalBroker.clear();
    delegatedApprovalBroker.setBroadcast(() => {});
  });

  test.each([
    ["a colleague's action", { source: "delegated", peerId: "peer:a", actionType: "a.b.create" }],
    ["a request from the chat bot", { source: "chat", prompt: "Merge acme/shop#42?" }],
  ] as const)("asks the person here about %s", async (_what, input) => {
    const sent: unknown[] = [];
    delegatedApprovalBroker.setBroadcast((method, params) => sent.push({ method, params }));
    const verdict = delegatedApprovalBroker.requestVerdict(input, 60_000);
    const requestId = delegatedApprovalBroker.pendingIds()[0] ?? "";
    const params = { ...input, requestId, expiresAtMs: expect.any(Number) };
    expect(sent).toEqual([{ method: "federation.approvalRequest", params }]);
    expect(delegatedApprovalBroker.respond(requestId, true)).toBe(true);
    expect(await verdict).toBe("approved");
  });
});
