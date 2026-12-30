import { afterEach, describe, expect, test } from "bun:test";
import { BROKER_METHOD_LABELS } from "../util/approval-pending.ts";
import type { WaitingRequest } from "../util/consent-broker.ts";
import { TEAM_REQUEST_BROKERS, waitingTeamRequests } from "./team-requests.ts";
import { RAISE_TEAM_REQUEST, resetTeamRequests } from "./testing/team-requests.test-helpers.ts";

afterEach(resetTeamRequests);

describe("what colleagues ask and nobody has answered yet", () => {
  test("holds every kind of request that a colleague can send", () => {
    // Each prompt the gateway can raise has a label; what colleagues ask is named `federation.*`.
    const kinds = Object.keys(BROKER_METHOD_LABELS).filter((m) => m.startsWith("federation."));
    expect(Object.keys(RAISE_TEAM_REQUEST).sort()).toEqual(kinds.sort());
    for (const raise of Object.values(RAISE_TEAM_REQUEST)) void raise(60_000);
    expect(
      waitingTeamRequests()
        .map((r) => r.method)
        .sort(),
    ).toEqual(kinds.sort());
  });

  test("each request is listed as it was sent, and the one that ends first comes first", () => {
    const sent: WaitingRequest[] = [];
    for (const broker of TEAM_REQUEST_BROKERS) {
      broker.setBroadcast((method, params) => sent.push({ method, params } as WaitingRequest));
    }
    let ms = 90_000;
    for (const raise of Object.values(RAISE_TEAM_REQUEST)) {
      ms -= 10_000;
      void raise(ms);
    }
    expect(sent).toHaveLength(5);
    expect(waitingTeamRequests()).toEqual(sent.toReversed());
  });

  test("nothing waits when nobody asks", () => {
    expect(waitingTeamRequests()).toEqual([]);
  });
});
