import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNBOOK_READ_RESULT_MAX } from "./runbook-run.ts";
import {
  ARGO_REPLY,
  OTHER,
  PAY,
  rejection,
  setupRunbookRunTests,
} from "./testing/runbook-run.test-helpers.ts";

const fixture = setupRunbookRunTests();
const { harness } = fixture;

describe("a read step", () => {
  test("is a <service>.runbook.read of the named tool, with no prompt, and its result is returned once", async () => {
    const h = harness();
    const out = await h.svc.run({
      ref: h.recordId,
      runbook: "pay-rollback",
      step: 2,
      clientId: "c",
    });
    expect(out).toMatchObject({ kind: "read", status: "ok", result: ARGO_REPLY });
    expect(h.prompts).toEqual([]);
    expect(h.dispatched).toHaveLength(1);
    expect(h.dispatched[0]).toMatchObject({
      type: "argocd.runbook.read",
      payload: { mcpToolId: "argocd_argocd_get", input: { name: "pay-app" } },
      runbookStep: { runbook: "pay-rollback", step: 2, kind: "read" },
    });
    const row = fixture.db
      .query("SELECT hitl_status FROM audit_log WHERE action_type = 'argocd.runbook.read'")
      .get() as { hitl_status: string };
    expect(row.hitl_status).toBe("not_required");
  });

  test("a result over the cap is withheld from the reply", async () => {
    const h = harness({ readReply: { blob: "x".repeat(RUNBOOK_READ_RESULT_MAX + 1) } });
    const out = await h.svc.run({
      ref: h.recordId,
      runbook: "pay-rollback",
      step: 2,
      clientId: "c",
    });
    expect(out).toMatchObject({ status: "ok", resultWithheld: true });
    expect(out.result).toBeUndefined();
  });
});

describe("check steps, step numbers and matching", () => {
  test("a check is marked done, never run; a read or action cannot be marked done", async () => {
    const h = harness();
    expect(h.svc.done({ ref: h.recordId, runbook: "pay-rollback", step: 1 })).toEqual({
      runbook: "pay-rollback",
      step: 1,
      status: "done",
    });
    expect(h.svc.list(h.recordId).runbooks[0]?.steps[0]?.status).toBe("done");
    expect(
      (
        await rejection(
          h.svc.run({ ref: h.recordId, runbook: "pay-rollback", step: 1, clientId: "c" }),
        )
      ).code,
    ).toBe("ERR_RUNBOOK_STEP_KIND");
    expect(
      (await rejection(() => h.svc.done({ ref: h.recordId, runbook: "pay-rollback", step: 3 })))
        .code,
    ).toBe("ERR_RUNBOOK_STEP_KIND");
  });

  test("a step outside the runbook and a runbook that does not match are refused", async () => {
    const h = harness();
    for (const step of [0, 5, 1.5]) {
      expect(
        (await rejection(() => h.svc.done({ ref: h.recordId, runbook: "pay-rollback", step })))
          .code,
      ).toBe("ERR_RUNBOOK_STEP_NOT_FOUND");
    }
    expect(
      (await rejection(() => h.svc.done({ ref: h.recordId, runbook: "checkout-only", step: 1 })))
        .code,
    ).toBe("ERR_RUNBOOK_NOT_MATCHED");
    writeFileSync(
      join(fixture.dir, "runbooks", "other.toml"),
      OTHER.replace('services = ["checkout"]', 'sources = ["jira"]').replace(
        'kind = "check"\ntext = "x"',
        'kind = "read"\nservice = "argocd"\ntool = "argocd_get"',
      ),
    );
    expect(
      (
        await rejection(
          h.svc.run({ ref: h.recordId, runbook: "checkout-only", step: 1, clientId: "c" }),
        )
      ).code,
    ).toBe("ERR_RUNBOOK_NOT_MATCHED");
  });

  test("editing a runbook starts its state fresh (the state is kept per content hash)", () => {
    const h = harness();
    h.svc.done({ ref: h.recordId, runbook: "pay-rollback", step: 1 });
    writeFileSync(join(fixture.dir, "runbooks", "pay.toml"), `${PAY}\n# edited\n`);
    expect(h.svc.list(h.recordId).runbooks[0]?.steps[0]?.status).toBeNull();
  });
});
