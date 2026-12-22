import { describe, expect, test } from "bun:test";
import { isBeforeReadActionType } from "../../../src/engine/before-state.ts";
import { APPROVALS_METHODS } from "../../../src/ipc/approvals-rpc.ts";
import {
  AGENT_1,
  AGENT_2,
  OWNER_A,
  OWNER_B,
  type SeenRequest,
  setupApprovalsFlowTests,
} from "./approvals-flow.test-helpers.ts";

const fixture = setupApprovalsFlowTests();
const { rpc, propose, writes } = fixture;

async function code(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return (e as { rpcData?: { code?: string } }).rpcData?.code;
  }
  throw new Error("expected a rejection");
}

describe("who may use the queue, and who can see a capture", () => {
  test.each(["unk", "web", "chat", AGENT_1])(
    "%s is refused on all four approvals methods",
    async (client) => {
      const id = await propose(AGENT_2);
      for (const m of APPROVALS_METHODS) {
        expect(await code(rpc(client, m, { id })), `${client} ${m}`).toBe(
          "ERR_CAPTURE_FORBIDDEN_CLIENT",
        );
      }
      expect(fixture.store.get(id)?.state).toBe("proposed");
      expect(fixture.dispatched).toEqual([]);
    },
  );

  test("capture.state and capture.mine answer the submitting connection only", async () => {
    const id = await propose(AGENT_1);
    expect(await rpc(AGENT_1, "capture.state", { id })).toMatchObject({
      state: "proposed",
      kind: "action",
    });
    const mine = (await rpc(AGENT_1, "capture.mine")) as { captures: Array<{ id: string }> };
    expect(mine.captures.map((c) => c.id)).toEqual([id]);

    // Another agent connection cannot tell this id from an absent one.
    const other = await rpc(AGENT_2, "capture.mine");
    expect(other).toEqual({ captures: [] });
    let foreign = "";
    let absent = "";
    try {
      await rpc(AGENT_2, "capture.state", { id });
    } catch (e) {
      foreign = (e as Error).message;
    }
    try {
      await rpc(AGENT_2, "capture.state", { id: "cap_00000000000000000000000000000000" });
    } catch (e) {
      absent = (e as Error).message;
    }
    expect(foreign).not.toBe("");
    expect(foreign.replace(id, "ID")).toBe(
      absent.replace("cap_00000000000000000000000000000000", "ID"),
    );
  });

  test("one connection holds at most 3 proposed actions; another can still propose; a decided one frees a slot", async () => {
    const ids = [await propose(), await propose(), await propose()];
    expect(await code(propose())).toBe("ERR_CAPTURE_QUEUE_FULL");
    expect(await propose(AGENT_2)).toMatch(/^cap_/);
    await rpc(OWNER_A, "approvals.decline", { id: ids[0] as string });
    expect(await propose()).toMatch(/^cap_/);
  });

  test("two owners approving the same id: the second is ERR_CAPTURE_STATE and the action runs once", async () => {
    const id = await propose();
    fixture.answer = () => "hold";
    const first = rpc(OWNER_A, "approvals.approve", { id });
    // Let the first reach its prompt (the row is claimed, `executing`).
    while (fixture.held.length === 0) await new Promise((r) => setTimeout(r, 1));
    expect(await code(rpc(OWNER_B, "approvals.approve", { id }))).toBe("ERR_CAPTURE_STATE");
    const req = fixture.held[0] as SeenRequest;
    fixture.coordinator.handleRespond(OWNER_A, {
      requestId: req.requestId,
      approved: true,
      answerSource: "human",
    });
    expect(await first).toMatchObject({ id, state: "executed" });
    expect(writes()).toHaveLength(1);
    // And after it finished, a third approval is refused too.
    expect(await code(rpc(OWNER_B, "approvals.approve", { id }))).toBe("ERR_CAPTURE_STATE");
  });

  test("captures.* still serves an undeclared connection for a listing, but it can no longer accept an action: every action proposal is approved only through approvals.approve (AD3b)", async () => {
    const id = await propose();
    const listed = (await rpc("unk", "captures.list", { kind: "action" })) as {
      captures: Array<{ id: string }>;
    };
    expect(listed.captures.map((c) => c.id)).toEqual([id]);
    // An undeclared connection's raw accept is refused (the owner command is named), whatever
    // the answer source; nothing is prompted or dispatched.
    fixture.answer = () => ({ approved: true });
    expect(await code(rpc("unk", "captures.accept", { id }))).toBe("ERR_CAPTURE_FORBIDDEN_CLIENT");
    expect(fixture.dispatched.filter((a) => !isBeforeReadActionType(a.type))).toEqual([]);
    // approvals.approve is human-only: an answer that reports no source becomes a decline.
    const viaApprovals = (await rpc(OWNER_A, "approvals.approve", { id })) as { state: string };
    expect(viaApprovals.state).toBe("rejected");
  });
});

describe("the sink off", () => {
  test("approve is ERR_CAPTURE_DISABLED and decline still drains the queue", async () => {
    const id = await propose();
    fixture.sinkConfig = "off";
    expect(await code(rpc(OWNER_A, "approvals.approve", { id }))).toBe("ERR_CAPTURE_DISABLED");
    expect(fixture.dispatched).toEqual([]);
    expect(fixture.seen).toEqual([]);
    expect(await rpc(OWNER_A, "approvals.decline", { id })).toEqual({ id, state: "rejected" });
  });
});
