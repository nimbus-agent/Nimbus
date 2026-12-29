import { describe, expect, test } from "bun:test";
import { dispatchFederationRpc, type FederationRpcContext } from "./federation-rpc.ts";
import type { SendFederatedOverWireOptions } from "./lan-client.ts";
import { generateBoxKeypair } from "./lan-crypto.ts";
import { setupFederationRpcTests } from "./testing/federation-rpc.test-helpers.ts";

/** How long this gateway waits for ONE colleague: minutes where a person decides, seconds where not. */
const fixture = setupFederationRpcTests();
const TEN_MINUTES = 10 * 60_000;

async function sentFor(
  method: string,
  params: Record<string, unknown>,
): Promise<Pick<SendFederatedOverWireOptions, "method" | "params" | "answerTimeoutMs">> {
  fixture.index.addLanPeer({
    peerId: "peer:b",
    peerPubkey: generateBoxKeypair().publicKey,
    direction: "outbound",
    hostIp: "127.0.0.1",
    hostPort: 7475,
  });
  const sent: SendFederatedOverWireOptions[] = [];
  const ctx: FederationRpcContext = {
    ...fixture.ctx(),
    index: fixture.index,
    selfIdentity: generateBoxKeypair(),
    sendOverWire: (opts) => {
      sent.push(opts);
      return Promise.resolve({ kind: "error", error: "no_grant" });
    },
  };
  await dispatchFederationRpc(method, params, ctx);
  expect(sent).toHaveLength(1);
  const { method: m, params: p, answerTimeoutMs } = sent[0] as SendFederatedOverWireOptions;
  return { method: m, params: p, answerTimeoutMs };
}

describe("asking one colleague", () => {
  test("a query waits ten minutes; the question stays open there, so no wait is sent", async () => {
    const params = { namespace: "ns", purpose: "p" };
    expect(await sentFor("federation.ask", { peerId: "peer:b", ...params })).toEqual({
      method: "federation.query",
      params,
      answerTimeoutMs: TEN_MINUTES,
    });
  });

  test("a team tool waits ten minutes and says so, because approvers may have to vote", async () => {
    const params = { entry: "prod-aws", toolId: "aws.ec2.instance.stop", purpose: "p", args: {} };
    expect(await sentFor("federation.askInvoke", { peerId: "peer:b", ...params })).toEqual({
      method: "federation.invoke",
      params: { ...params, waitMs: TEN_MINUTES },
      answerTimeoutMs: TEN_MINUTES,
    });
  });

  test("an expertise rank comes from a program, within five seconds", async () => {
    const rank = await sentFor("federation.askExpertise", {
      peerId: "peer:b",
      query: "q",
      purpose: "p",
    });
    expect(rank.answerTimeoutMs).toBe(5000);
  });

  test("the merged team audit waits five seconds for each colleague", async () => {
    const slice = await sentFor("team.auditMerged", { namespace: "ns" });
    expect(slice).toMatchObject({ method: "federation.auditExport", answerTimeoutMs: 5000 });
  });
});
