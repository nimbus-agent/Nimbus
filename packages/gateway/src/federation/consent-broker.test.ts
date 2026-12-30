import { expect, test } from "bun:test";
import { FederationConsentBroker } from "./consent-broker.ts";

const QUERY = { peerId: "peer:a", namespace: "n", purpose: "x", role: "viewer" };

test("request broadcasts and resolves on respond(approved=true)", async () => {
  const broker = new FederationConsentBroker();
  const sent: Array<{ method: string; params: unknown }> = [];
  broker.setBroadcast((method, params) => sent.push({ method, params }));
  const p = broker.requestVerdict(QUERY, 1000);
  const requestId = broker.pendingIds()[0] as string;
  const params = { ...QUERY, requestId, expiresAtMs: expect.any(Number) };
  expect(sent).toEqual([{ method: "federation.consentRequest", params }]);
  broker.respond(requestId, true);
  expect(await p).toBe("approved");
});

test("respond(false) resolves denied; unknown id is a no-op", async () => {
  const broker = new FederationConsentBroker();
  broker.setBroadcast(() => {});
  const p = broker.requestVerdict(QUERY, 1000);
  const rid = broker.pendingIds()[0] as string;
  expect(broker.respond("nope", true)).toBe(false); // unknown id → not matched
  expect(broker.respond(rid, false)).toBe(true); // matched
  expect(await p).toBe("denied");
});

test("an unanswered question ends as no answer, never as a no, and leaves nothing pending", async () => {
  const broker = new FederationConsentBroker();
  broker.setBroadcast(() => {});
  expect(await broker.requestVerdict(QUERY, 20)).toBe("no_answer");
  expect(broker.pendingIds()).toHaveLength(0);
});
