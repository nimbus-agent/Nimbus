import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { WaitingRequest } from "../../util/consent-broker.ts";
import { QuorumCoordinator, type QuorumVote } from "./quorum-coordinator.ts";

const VOTE: QuorumVote = {
  peerId: "peer:asker",
  entry: "prod-warehouse",
  toolId: "warehouse_query",
  purpose: "monthly numbers",
  inputs: '{"sql":"select 1"}',
  approversNeeded: 2,
};

function coordinator() {
  const coord = new QuorumCoordinator();
  const sent: WaitingRequest[] = [];
  coord.setBroadcast((method, params) => sent.push({ method, params } as WaitingRequest));
  /** Starts a vote and gives back its result and how to answer it. */
  const start = (ms: number, gone?: AbortSignal) => {
    const result = coord.collect(VOTE, { ms, gone });
    const requestId = coord.pendingIds().at(-1) ?? "";
    const answer = (who: string, yes: boolean) => coord.respond(requestId, who, yes);
    return { result, requestId, answer };
  };
  return { coord, sent, start };
}

describe("QuorumCoordinator (I21)", () => {
  afterEach(() => setSystemTime());

  test("a vote says what it is about and until when it waits, and is listed as it was sent", async () => {
    setSystemTime(new Date(1_000));
    const { coord, sent, start } = coordinator();
    const { result, requestId, answer } = start(10_000);
    const params = { ...VOTE, requestId, expiresAtMs: 11_000 };
    expect(sent).toEqual([{ method: "federation.quorumRequest", params }]);
    expect(coord.pendingRequests()).toEqual(sent);
    answer("peer:a", true); // one yes of two: the vote goes on
    expect(coord.pendingRequests()).toEqual(sent);
    answer("peer:b", false);
    expect(coord.pendingRequests()).toEqual([]);
    expect((await result).outcome).toBe("denied");
  });

  test("resolves 'approved' only after N distinct peers approve", async () => {
    const { result, answer } = coordinator().start(10_000);
    answer("peer:a", true);
    answer("peer:b", true);
    expect(await result).toEqual({ outcome: "approved", approvers: ["peer:a", "peer:b"] });
  });

  test("does NOT count the same peer twice (no double-count)", async () => {
    const { result, answer } = coordinator().start(50);
    answer("peer:a", true);
    answer("peer:a", true); // duplicate — ignored
    // The window elapses with only 1 distinct approver.
    expect((await result).outcome).toBe("failed");
  });

  test("a single explicit denial aborts immediately (fail-closed, D9)", async () => {
    const { result, answer } = coordinator().start(10_000);
    answer("peer:a", true);
    answer("peer:b", false); // denial
    expect((await result).outcome).toBe("denied");
  });

  test("times out to 'failed' with the partial approver set", async () => {
    const { result, answer } = coordinator().start(30);
    answer("peer:a", true);
    expect(await result).toEqual({ outcome: "failed", approvers: ["peer:a"] });
  });

  test("ends as 'failed' at once when the asker hangs up, and a late vote finds nothing", async () => {
    const gone = new AbortController();
    const { result, answer } = coordinator().start(60_000, gone.signal);
    answer("peer:a", true);
    gone.abort();
    expect(await result).toEqual({ outcome: "failed", approvers: ["peer:a"] });
    expect(answer("peer:b", true)).toBe(false);
  });

  test("asks nobody when the asker is gone already or there is no time left", async () => {
    const { coord, sent } = coordinator();
    const failed = { outcome: "failed", approvers: [] } as const;
    expect(await coord.collect(VOTE, { ms: 60_000, gone: AbortSignal.abort() })).toEqual(failed);
    expect(await coord.collect(VOTE, { ms: 0 })).toEqual(failed);
    expect(sent).toEqual([]);
  });

  test("ignores responses for an unknown/expired requestId", () => {
    expect(coordinator().coord.respond("nope", "peer:a", true)).toBe(false);
  });
});
