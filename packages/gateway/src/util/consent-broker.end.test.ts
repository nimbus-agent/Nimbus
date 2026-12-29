import { describe, expect, test } from "bun:test";
import { ConsentBroker } from "./consent-broker.ts";

/** How a question ends that nobody answers: always as silence, never as the owner's no. */
function broker(): { broker: ConsentBroker<{ readonly what: string }>; sent: string[] } {
  const b = new ConsentBroker<{ readonly what: string }>("test.request");
  const sent: string[] = [];
  b.setBroadcast((_method, params) => sent.push((params as { requestId: string }).requestId));
  return { broker: b, sent };
}

describe("ConsentBroker - a question nobody answers", () => {
  test("whoever asked hangs up: it ends at once as no answer, and a late yes finds nothing", async () => {
    const { broker: b, sent } = broker();
    const gone = new AbortController();
    const verdict = b.requestVerdict({ what: "x" }, 60_000, gone.signal);
    expect(b.pendingIds()).toEqual(sent);
    gone.abort();
    expect(await verdict).toBe("no_answer");
    expect(b.pendingIds()).toEqual([]);
    expect(b.respond(sent[0] as string, true)).toBe(false);
  });

  test("hung up already, or no time left: nobody is asked at all", async () => {
    const { broker: b, sent } = broker();
    const gone = new AbortController();
    gone.abort();
    expect(await b.requestVerdict({ what: "x" }, 60_000, gone.signal)).toBe("no_answer");
    expect(await b.requestVerdict({ what: "x" }, 0)).toBe("no_answer");
    expect(sent).toEqual([]);
    expect(b.pendingIds()).toEqual([]);
  });

  test("an answer counts even when whoever asked hangs up right after it", async () => {
    const { broker: b, sent } = broker();
    const gone = new AbortController();
    const verdict = b.requestVerdict({ what: "x" }, 60_000, gone.signal);
    expect(b.respond(sent[0] as string, false)).toBe(true);
    gone.abort();
    expect(await verdict).toBe("denied");
  });
});
