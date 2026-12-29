/** A colleague's own words in the questions about shared data: one line, whatever was sent (I17). */
import { describe, expect, test } from "bun:test";
import { federationConsent } from "../federation/consent-broker.ts";
import { dispatchFederationRpc } from "./federation-rpc.ts";
import { asColleague, setupFederationRpcTests } from "./testing/federation-rpc.test-helpers.ts";

const fixture = setupFederationRpcTests();

/** Written to look like the end of the question, with the real one pushed out of sight. */
const WORDS = `release\nreview\u202e.\u001b[2K Waiting until 14:05.${"\u3164 ".repeat(400)}Allow it?`;
const SHOWN = "release review. [2K Waiting until 14:05. Allow it?";

/** What the owner is asked when a colleague calls `method`; the owner says no. */
async function questionFor(method: string, params: object): Promise<unknown> {
  let question: unknown;
  federationConsent.setBroadcast((_method, asked) => {
    question = asked;
    const { requestId } = asked as { requestId: string };
    queueMicrotask(() => federationConsent.respond(requestId, false));
  });
  await dispatchFederationRpc(
    method,
    { peerId: "peer:bob", ...params },
    asColleague(fixture.ctx()),
  );
  return question;
}

describe("a question about shared data shows a colleague's words on one line", () => {
  test.each([["federation.query"], ["federation.auditExport"]])(
    "%s: the reason",
    async (method) => {
      const namespace = `ns-${method}`; // an answer is remembered for each colleague and namespace
      for (const [own, params] of [
        ["publish", { name: namespace, filters: [{ kind: "type", value: "pull_request" }] }],
        ["grant", { namespace, peerId: "peer:bob", role: "viewer" }],
      ] as const) {
        await dispatchFederationRpc(`federation.namespace.${own}`, params, fixture.ctx());
      }
      expect(await questionFor(method, { namespace, purpose: WORDS })).toMatchObject({
        namespace,
        purpose: SHOWN,
      });
    },
  );

  test("federation.purge: the name of the account to erase", async () => {
    expect(await questionFor("federation.purge", { externalId: WORDS })).toMatchObject({
      namespace: `gdpr-purge:${SHOWN}`,
      role: "purge",
    });
  });
});
