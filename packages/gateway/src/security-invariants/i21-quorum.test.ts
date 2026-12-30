import { describe, expect, test } from "bun:test";
import { VOTE } from "../federation/testing/team-requests.test-helpers.ts";

describe("I21 — quorum counts only DISTINCT authenticated peers", () => {
  test("the same peer approving twice does not satisfy a 2-of-N quorum", async () => {
    const { QuorumCoordinator } = await import("../engine/quorum/quorum-coordinator.ts");
    const coord = new QuorumCoordinator();
    const p = coord.collect({ ...VOTE, approversNeeded: 2 }, { ms: 30 });
    const requestId = coord.pendingIds()[0] ?? "";
    coord.respond(requestId, "peer:a", true);
    coord.respond(requestId, "peer:a", true); // duplicate — must NOT count
    const r = await p;
    expect(r.outcome).toBe("failed"); // window elapses with only 1 distinct approver
  });
});
