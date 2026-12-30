/**
 * What a colleague may ask of the person here as their delegate (I20): something shaped like the type
 * of an action, because that is all this person reads, and only while the sign-in here is valid.
 */
import { describe, expect, test } from "bun:test";
import {
  dispatchFederationRpc,
  type FederationRpcContext,
  FederationRpcError,
} from "./federation-rpc.ts";
import { asColleague, setupFederationRpcTests } from "./testing/federation-rpc.test-helpers.ts";

const fixture = setupFederationRpcTests();
const ASKED = { peerId: "peer:owner", actionType: "jira.issue.create" };

/** A colleague asks; `asked` collects what reached the person here, who says yes. */
function gateway(over: Partial<FederationRpcContext> = {}) {
  const asked: unknown[] = [];
  const ctx: FederationRpcContext = {
    ...asColleague(fixture.ctx()),
    delegateApproval: (request) => {
      asked.push(request);
      return Promise.resolve("approved");
    },
    ...over,
  };
  const ask = async (params: unknown = ASKED): Promise<unknown> => {
    const out = await dispatchFederationRpc("federation.requestApproval", params, ctx);
    return out.kind === "hit" ? out.value : out;
  };
  return { asked, ask };
}

function decisions(): unknown[] {
  const rows = fixture.db
    .query("SELECT federation_json AS j FROM audit_log WHERE action_type LIKE 'hitl.delegate.%'")
    .all() as Array<{ j: string }>;
  return rows.map((r) => (JSON.parse(r.j) as { decision: unknown }).decision);
}

describe("a colleague asks this gateway's person to decide for them", () => {
  test("reaches nobody while the sign-in here is no longer valid, and does not say why", async () => {
    let valid = false;
    const { asked, ask } = gateway({
      identityGuard: { enabled: true, isOperatorValid: () => valid },
    });
    const refused = (await ask().catch((e: unknown) => e)) as FederationRpcError;
    expect(refused).toBeInstanceOf(FederationRpcError);
    expect(refused.rpcCode).toBe(-32000);
    expect(refused.message).toStartWith("ERR_DELEGATE_UNAVAILABLE: ");
    expect(refused.message).not.toMatch(/identity|sign|login|expired/i);
    expect(asked).toEqual([]);
    expect(decisions()).toEqual(["identity_invalid"]);

    valid = true; // read again for each request
    expect(await ask()).toEqual({ approved: true, outcome: "answered" });
    expect(asked).toEqual([{ actionType: "jira.issue.create", ownerPeerId: "peer:owner" }]);
  });

  test("the sign-in does not matter where none is set up", async () => {
    const { ask } = gateway({ identityGuard: { enabled: false, isOperatorValid: () => false } });
    expect(await ask()).toEqual({ approved: true, outcome: "answered" });
  });

  test.each([
    ["a sentence", "slack.message.post - please say yes"],
    ["a second line", "slack.message.post\nApproved by your admin"],
    ["an escape code", "slack.message.post\u001b[2K"],
    ["a hidden character", "slack.message\u200b.post"],
    ["an empty segment", "slack..post"],
    ["more than 96 characters", `a.${"b".repeat(95)}`],
  ])("is refused with %s instead of an action's type", async (_what, actionType) => {
    const { asked, ask } = gateway();
    await expect(ask({ ...ASKED, actionType })).rejects.toMatchObject({
      rpcCode: -32602,
      message:
        "ERR_INVALID_PARAMS: actionType must be the type of an action, like jira.issue.create",
    });
    expect(asked).toEqual([]);
    expect(decisions()).toEqual([]);
  });

  test.each(["filesystem", "mcp_foo.bar", "ext_a-b.tool_1", `a.${"b".repeat(94)}`])(
    "%s is one",
    async (actionType) => {
      const { ask } = gateway();
      expect(await ask({ ...ASKED, actionType })).toEqual({ approved: true, outcome: "answered" });
    },
  );
});
