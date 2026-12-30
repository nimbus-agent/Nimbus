import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { ConsentBroker, type WaitingRequest } from "./consent-broker.ts";

/** What a request says about itself while it waits for the owner. */
describe("ConsentBroker - a waiting request", () => {
  afterEach(() => setSystemTime());

  test("says until when it waits, and is listed exactly as it was sent", async () => {
    setSystemTime(new Date(1_000));
    const broker = new ConsentBroker<{ readonly what: string }>("test.request");
    const sent: WaitingRequest[] = [];
    broker.setBroadcast((method, params) => sent.push({ method, params } as WaitingRequest));

    const first = broker.requestVerdict({ what: "a" }, 60_000);
    const second = broker.requestVerdict({ what: "b" }, 5_000);
    const [a = "none", b = "none"] = broker.pendingIds();
    const asSent: unknown[] = [
      { method: "test.request", params: { what: "a", requestId: a, expiresAtMs: 61_000 } },
      { method: "test.request", params: { what: "b", requestId: b, expiresAtMs: 6_000 } },
    ];
    expect<unknown[]>(sent).toEqual(asSent);
    expect(broker.pendingRequests()).toEqual(sent);

    broker.respond(a, true);
    expect(broker.pendingRequests()).toEqual(sent.slice(1));
    broker.respond(b, false);
    expect(broker.pendingRequests()).toEqual([]);
    expect(await Promise.all([first, second])).toEqual(["approved", "denied"]);
  });

  test("its id and its end are the broker's own, whatever the input holds", async () => {
    setSystemTime(new Date(1_000));
    const broker = new ConsentBroker<object>("test.request");
    const verdict = broker.requestVerdict({ requestId: "mine", expiresAtMs: 9e15 }, 5_000);
    const [id = "none"] = broker.pendingIds();
    expect(id).not.toBe("mine");
    expect(broker.pendingRequests()[0]?.params).toEqual({ requestId: id, expiresAtMs: 6_000 });
    broker.respond(id, false);
    expect(await verdict).toBe("denied");
  });
});
