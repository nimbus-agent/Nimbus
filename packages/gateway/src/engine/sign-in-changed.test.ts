/** A sign-in to another account while the owner is asked: what was approved for the first one is not sent. */
import { describe, expect, test } from "bun:test";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { retireChildrenFor } from "../ipc/connector-rpc-handlers/sign-in-restart.ts";
import { classifyDoorRejection } from "./door-rejection.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "./executor.ts";
import { SIGN_IN_CHANGED_REFUSAL, watchSignIn } from "./pinned-state.ts";
import type { PlannedAction } from "./types.ts";

const CHANGE: PlannedAction = {
  type: "linear.issue.update",
  payload: { issueId: "ENG-42", title: "done" },
};

function harness(whileAsked: () => void, approved = true) {
  const sent: PlannedAction[] = [];
  const audited: string[] = [];
  const ledger: string[] = [];
  const exec = new ToolExecutor(
    {
      requestApproval: async () => {
        whileAsked();
        return { approved, answerSource: "human" as const };
      },
    },
    { recordAudit: (row) => audited.push(row.hitlStatus) },
    {
      dispatch: async (action) => {
        sent.push(action);
        return {};
      },
    },
    undefined,
    { append: (row) => ledger.push(row.resultStatus) },
    NO_POLICY_OVERLAY,
  );
  return { exec, sent, audited, ledger };
}

describe("the credential changes while the owner is asked", () => {
  test("an approval is refused, recorded as a refusal, and nothing is sent", async () => {
    const h = harness(() => retireChildrenFor(undefined, ["linear"]));
    expect(await h.exec.execute(CHANGE)).toEqual({
      status: "rejected",
      reason: SIGN_IN_CHANGED_REFUSAL,
    });
    expect(h.sent).toEqual([]);
    expect(h.audited).toEqual(["rejected"]);
    expect(h.ledger).toEqual(["blocked"]);
  });

  test("the next request goes out under the new sign-in", async () => {
    retireChildrenFor(undefined, ["linear"]);
    const h = harness(() => {});
    expect((await h.exec.execute(CHANGE)).status).toBe("ok");
    expect(h.sent).toHaveLength(1);
  });

  test("another connector's sign-in changes nothing", async () => {
    const h = harness(() => retireChildrenFor(undefined, ["jira", "github"]));
    expect((await h.exec.execute(CHANGE)).status).toBe("ok");
  });

  test.each(["aws", "azure", "gcp", "hashicorp_vault"])(
    "an infrastructure run is refused after a new %s sign-in, whose credential it uses",
    (cloud) => {
      const changed = watchSignIn("iac");
      retireChildrenFor(undefined, [cloud]);
      expect(changed("approved")).toBe(SIGN_IN_CHANGED_REFUSAL);
    },
  );

  test("a decline stays the owner's decline", async () => {
    const h = harness(() => retireChildrenFor(undefined, ["linear"]), false);
    const result = await h.exec.execute(CHANGE);
    expect(result.status).toBe("rejected");
    expect(result).not.toMatchObject({ reason: SIGN_IN_CHANGED_REFUSAL });
  });

  test("a door does not call it a decline", () => {
    const written = CONNECTOR_WRITE_ROWS.find((r) => r.actionType === CHANGE.type);
    expect(written).toBeDefined();
    expect(classifyDoorRejection(written, SIGN_IN_CHANGED_REFUSAL)).toBe(
      "ERR_ACTION_GUARD_REFUSED",
    );
  });
});
