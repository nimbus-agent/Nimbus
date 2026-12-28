// A consent request remembers which connection raised it, so a gate can send the request to that
// connection alone, refuse an answer from a connection that may not give it, and deny the request
// when its caller goes away.
import { afterEach, describe, expect, test } from "bun:test";
import { ConsentBroker, type ConsentOrigin } from "./consent-broker.ts";

const brokers: ConsentBroker<{ readonly n: number }>[] = [];
function broker(): ConsentBroker<{ readonly n: number }> {
  const b = new ConsentBroker<{ readonly n: number }>("x.approvalRequest");
  brokers.push(b);
  b.setTargetedSend(() => true); // delivered; a test that watches the send sets its own
  return b;
}
afterEach(() => {
  for (const b of brokers.splice(0)) b.clear();
});

const A: ConsentOrigin = { clientId: "a", kind: "cli" };
const B: ConsentOrigin = { clientId: "b", kind: "editor" };

function onlyId(b: ConsentBroker<{ readonly n: number }>): string {
  const ids = b.pendingIds();
  expect(ids).toHaveLength(1);
  return ids[0] ?? "";
}

describe("ConsentBroker origin", () => {
  test("requestVerdictFrom sends through the targeted send, with the origin, and not the broadcast", () => {
    const b = broker();
    const broadcast: unknown[] = [];
    const sent: Array<{ method: string; params: unknown; origin: ConsentOrigin | undefined }> = [];
    b.setBroadcast((method, params) => broadcast.push({ method, params }));
    b.setTargetedSend((method, params, origin) => sent.push({ method, params, origin }) > 0);
    void b.requestVerdictFrom({ n: 1 }, 60_000, A);
    expect(broadcast).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe("x.approvalRequest");
    expect(sent[0]?.origin).toEqual(A);
    expect(sent[0]?.params).toMatchObject({ n: 1, requestId: onlyId(b) });
  });

  test("request still broadcasts", () => {
    const b = broker();
    const broadcast: unknown[] = [];
    b.setBroadcast((method) => broadcast.push(method));
    b.setTargetedSend(() => {
      throw new Error("not this one");
    });
    void b.request({ n: 1 }, 60_000);
    expect(broadcast).toEqual(["x.approvalRequest"]);
  });

  test("respondIf settles only when the predicate accepts the request's origin", async () => {
    const b = broker();
    const seen: Array<ConsentOrigin | undefined> = [];
    const verdict = b.requestFrom({ n: 1 }, 60_000, B);
    const id = onlyId(b);
    expect(
      b.respondIf(id, true, (o) => {
        seen.push(o);
        return false;
      }),
    ).toBe(false);
    expect(seen).toEqual([B]);
    expect(b.pendingIds()).toEqual([id]);
    expect(b.respondIf(id, true, () => true)).toBe(true);
    expect(await verdict).toBe(true);
  });

  test("respondIf on an unknown id is false and never asks the predicate", () => {
    const b = broker();
    let asked = false;
    expect(
      b.respondIf("nope", true, () => {
        asked = true;
        return true;
      }),
    ).toBe(false);
    expect(asked).toBe(false);
  });

  test("a request with no origin hands the predicate undefined", () => {
    const b = broker();
    void b.requestVerdictFrom({ n: 1 }, 60_000, undefined);
    let got: ConsentOrigin | undefined | "unset" = "unset";
    b.respondIf(onlyId(b), false, (o) => {
      got = o;
      return false;
    });
    expect(got).toBeUndefined();
  });

  test("denyFrom denies only that connection's requests", async () => {
    const b = broker();
    const fromA = b.requestVerdictFrom({ n: 1 }, 60_000, A);
    const fromB = b.requestVerdictFrom({ n: 2 }, 60_000, B);
    void b.requestVerdictFrom({ n: 3 }, 60_000, undefined);
    expect(b.denyFrom("a")).toBe(1);
    expect(await fromA).toBe("denied");
    expect(b.pendingIds()).toHaveLength(2);
    expect(b.denyFrom("a")).toBe(0);
    expect(await Promise.race([fromB, Promise.resolve("still pending")])).toBe("still pending");
    expect(b.denyFrom("b")).toBe(1);
    expect(await fromB).toBe("denied");
    expect(b.pendingIds()).toHaveLength(1);
  });
});

describe("ConsentBroker origin fails closed (review 2026-12-22)", () => {
  test("a request the targeted send could not deliver is denied at once", async () => {
    const b = broker();
    b.setTargetedSend(() => false);
    expect(await b.requestVerdictFrom({ n: 1 }, 60_000, A)).toBe("denied");
    expect(b.pendingIds()).toEqual([]);
  });

  test("with no targeted send set, an origin-aware request is denied, never broadcast", async () => {
    const b = new ConsentBroker<{ readonly n: number }>("x.approvalRequest");
    const broadcast: unknown[] = [];
    b.setBroadcast((m) => broadcast.push(m));
    expect(await b.requestVerdictFrom({ n: 1 }, 60_000, A)).toBe("denied");
    expect(broadcast).toEqual([]);
  });
});
