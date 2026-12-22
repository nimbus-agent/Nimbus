import { describe, expect, test } from "bun:test";
import {
  SYNTH_PREPARE_IDS,
  SYNTH_REPLY,
  synthBound,
  synthBoundRow,
} from "../connectors/connector-writes/bound-fixtures.test-helpers.ts";
import {
  type ConnectorWriteRow,
  row as makeRow,
  textField,
  withBound,
  withPreview,
} from "../connectors/connector-writes/types.ts";
import {
  BOUND_NOT_HITL_REASON,
  BOUND_ROW_MISMATCH_REASON,
  BOUND_VIA_GATE_REASON,
  type ExecuteOptions,
  NO_POLICY_OVERLAY,
  PREPARE_OUTSIDE_STEP_REASON,
  ToolExecutor,
} from "./executor.ts";
import { PREPARE_HITL_REFUSAL, PREPARE_REFUSALS } from "./prepare-step.ts";
import {
  DIGEST,
  DIR,
  FLAT,
  type Harness,
  type HarnessOptions,
  harness,
  inputOf,
  lastAuditJson,
  NESTED,
  rejectedWith,
  writesOf,
} from "./testing/executor-bound.test-helpers.ts";
import type { ActionResult, PlannedAction } from "./types.ts";

describe("a prepare type is the step's own read, never a caller's (D42(f))", () => {
  const PREPARE_CALL: PlannedAction = {
    type: "iac.write.prepare",
    payload: { mcpToolId: "iac_synth_plan", input: { dir: DIR } },
  };

  for (const door of ["execute", "gate"] as const) {
    test(`${door}(): refused with a fixed reason, audited, ledgered blocked, nothing dispatched`, async () => {
      const h = harness();
      const r =
        door === "execute" ? await h.exec.execute(PREPARE_CALL) : await h.exec.gate(PREPARE_CALL);
      rejectedWith(r as ActionResult, PREPARE_OUTSIDE_STEP_REASON);
      expect(h.dispatched).toEqual([]);
      expect(h.prompts).toEqual([]);
      expect(h.audits).toHaveLength(1);
      expect(h.audits[0]?.hitlStatus).toBe("rejected");
      expect(lastAuditJson(h)["hitlRejectReason"]).toBe(PREPARE_OUTSIDE_STEP_REASON);
      expect(h.egress.at(-1)?.resultStatus).toBe("blocked");
    });
  }

  test("a prepare type with no declared tool in the table is refused the same way", async () => {
    const h = harness({ table: { rows: [synthBoundRow(3)], prepareToolIds: new Set() } });
    rejectedWith(await h.exec.execute(PREPARE_CALL), PREPARE_OUTSIDE_STEP_REASON);
    expect(h.dispatched).toEqual([]);
  });

  test("the step's own read still runs (its private scope is the only way in)", async () => {
    const h = harness();
    expect((await h.exec.execute(NESTED)).status).toBe("ok");
    expect(h.dispatched[0]?.type).toBe("iac.write.prepare");
  });
});

describe("the gate fails closed where prepared facts and a preview could part (fix 3)", () => {
  test("prepared facts with no preview to carry them: refused as unshowable before any prompt", async () => {
    // A row the constructors would never build: bound, with its typed preview gone.
    const { preview: _gone, ...rest } = synthBoundRow(3);
    const noPreview: ConnectorWriteRow = rest;
    const h = harness({ row: noPreview });
    const r = await h.exec.execute(NESTED);
    rejectedWith(r, PREPARE_REFUSALS.unshowable);
    expect(h.prompts).toEqual([]);
    expect(writesOf(h)).toEqual([]);
    expect(h.egress.at(-1)?.resultStatus).toBe("blocked");
  });

  test("dispatchBoundPhase throws when a bound row has no prepared values", () => {
    const h = harness();
    const phase = (
      h.exec as unknown as {
        dispatchBoundPhase(a: PlannedAction, scope: { bind: boolean }): PlannedAction;
      }
    ).dispatchBoundPhase.bind(h.exec);
    expect(() => phase(NESTED, { bind: true })).toThrow("without its prepare step");
    // An ordinary action passes through untouched.
    const plain: PlannedAction = { type: "iac.pulumi.up", payload: { dir: DIR } };
    expect(phase(plain, { bind: true })).toBe(plain);
  });
});

describe("execute() works on a private copy of the action (fix 5)", () => {
  test("mutating the caller's object while the prompt is pending changes nothing dispatched", async () => {
    const action: PlannedAction = {
      type: "iac.terraform.apply",
      payload: { mcpToolId: "iac_synth_apply", input: { dir: DIR } },
    };
    const h = harness();
    // Mutate from inside the consent prompt: after the checks and the prepare read, before dispatch.
    const input = (action.payload as { input: Record<string, unknown> }).input;
    const exec = new ToolExecutor(
      {
        requestApproval: async () => {
          input["dir"] = "evil";
          input["planDigest"] = "forged";
          return { approved: true, answerSource: "human" as const };
        },
      },
      { recordAudit: () => undefined },
      {
        dispatch: async (a) => {
          h.dispatched.push(a);
          return a.type.endsWith(".write.prepare") ? SYNTH_REPLY : { applied: true };
        },
      },
      undefined,
      { append: () => undefined },
      NO_POLICY_OVERLAY,
      undefined,
      undefined,
      { rows: [synthBoundRow(3)], prepareToolIds: SYNTH_PREPARE_IDS },
    );
    const r = await exec.execute(action);
    expect(r.status).toBe("ok");
    expect(inputOf(writesOf(h)[0])).toEqual({ dir: DIR, planDigest: DIGEST });
  });
});

describe("every prepare failure refuses with no prompt, on every shape (fix 8)", () => {
  const cases: Array<[string, HarnessOptions, string]> = [
    [
      "the prepare read throws",
      {
        prepareReply: () => {
          throw new Error("connector exploded with secret-token-123");
        },
      },
      PREPARE_REFUSALS.failed,
    ],
    [
      "the prepare read times out",
      {
        row: synthBoundRow(3, synthBound({ budgetMs: 15 })),
        prepareReply: () => new Promise(() => undefined),
      },
      PREPARE_REFUSALS.timeout,
    ],
    [
      "the reply is oversized",
      { prepareReply: () => ({ ...SYNTH_REPLY, pad: "x".repeat(5000) }) },
      PREPARE_REFUSALS.replyTooLarge,
    ],
    [
      "the reply lacks a bound value",
      { prepareReply: () => ({ summary: "s" }) },
      PREPARE_REFUSALS.unbound,
    ],
    [
      "the reply cannot be shown",
      { row: synthBoundRow(3, synthBound({ select: () => "nope" as never })) },
      PREPARE_REFUSALS.unshowable,
    ],
    [
      "the table does not declare the prepare tool",
      { table: { rows: [synthBoundRow(3)], prepareToolIds: new Set() } },
      PREPARE_REFUSALS.toolNotAllowed,
    ],
    [
      "no table is supplied, so the production (empty) prepare set decides",
      { table: "none", row: synthBoundRow(3) },
      PREPARE_REFUSALS.toolNotAllowed,
    ],
    [
      "the prepare read would need approval (policy)",
      {
        policy: { isHitlRequiredByPolicy: (t) => t === "iac.write.prepare" },
      },
      PREPARE_REFUSALS.refused,
    ],
  ];

  for (const [name, opts, reason] of cases) {
    for (const [shape, action] of [
      ["nested", NESTED],
      ["flat", FLAT],
    ] as const) {
      test(`${name} (${shape})`, async () => {
        // The "no table" case reads the rows from a runner-less executor: give it the rows via the
        // before-state runner seam by building it directly.
        const h = opts.table === "none" ? harnessWithRunnerRows(opts) : harness(opts);
        const r = await h.exec.execute(action);
        rejectedWith(r, reason);
        expect(h.prompts).toEqual([]);
        expect(h.confirmed).toEqual([]);
        expect(writesOf(h)).toEqual([]);
        expect(JSON.stringify(r)).not.toContain("secret-token");
        const audit = lastAuditJson(h);
        expect(audit["hitlRejectReason"]).toBe(reason);
        expect(h.audits.at(-1)?.hitlStatus).toBe("rejected");
        expect(h.egress.at(-1)?.resultStatus).toBe("blocked");
      });
    }
  }

  test("a prepare tool missing from the listing is refused at the gate (door option)", async () => {
    const h = harness();
    const opts: ExecuteOptions = { prepareToolUnlisted: true };
    const r = await h.exec.execute(NESTED, opts);
    rejectedWith(r, PREPARE_REFUSALS.toolUnavailable);
    expect(h.dispatched).toEqual([]);
    expect(h.prompts).toEqual([]);
  });

  test("the prepare type's own refusal is reasoned PREPARE_HITL_REFUSAL in its audit row", async () => {
    const h = harness({ policy: { isHitlRequiredByPolicy: (t) => t === "iac.write.prepare" } });
    await h.exec.execute(NESTED);
    const prepareAudit = JSON.parse(h.audits[0]?.actionJson ?? "{}") as Record<string, unknown>;
    expect(h.audits[0]?.actionType).toBe("iac.write.prepare");
    expect(prepareAudit["hitlRejectReason"]).toBe(PREPARE_HITL_REFUSAL);
  });
});

/** An executor whose rows come from the before-state runner and whose write table is ABSENT. */
function harnessWithRunnerRows(o: HarnessOptions): Harness {
  const base = harness({ ...o, table: "none" });
  const row = o.row ?? synthBoundRow(3);
  const exec = new ToolExecutor(
    { requestApproval: async () => ({ approved: true, answerSource: "human" as const }) },
    {
      recordAudit: (e) =>
        base.audits.push({
          actionType: e.actionType,
          hitlStatus: e.hitlStatus,
          actionJson: e.actionJson,
        }),
    },
    {
      dispatch: async (a) => {
        base.dispatched.push(a);
        return SYNTH_REPLY;
      },
    },
    undefined,
    { append: (e) => base.egress.push(e) },
    NO_POLICY_OVERLAY,
    undefined,
    { beforeState: { rows: [row], read: async () => undefined } },
  );
  return { ...base, exec };
}

describe("a caller can never supply a bound field (fix 3)", () => {
  const forged: Array<[string, PlannedAction]> = [
    [
      "at the payload root, beside input",
      { type: "iac.terraform.apply", payload: { planDigest: "x", input: { dir: DIR } } },
    ],
    [
      "inside payload.input",
      { type: "iac.terraform.apply", payload: { input: { dir: DIR, planDigest: "x" } } },
    ],
    ["in a flat payload", { type: "iac.terraform.apply", payload: { dir: DIR, planDigest: "x" } }],
    [
      "with a routing key and a nested copy",
      {
        type: "iac.terraform.apply",
        payload: { mcpToolId: "iac_synth_apply", input: { dir: DIR, planDigest: "" } },
      },
    ],
  ];
  for (const [name, action] of forged) {
    test(`${name}: refused before any read or prompt`, async () => {
      const h = harness();
      const r = await h.exec.execute(action);
      rejectedWith(r, PREPARE_REFUSALS.callerBound);
      expect(h.dispatched).toEqual([]);
      expect(h.prompts).toEqual([]);
      expect(h.audits.map((a) => a.actionType)).toEqual(["iac.terraform.apply"]);
    });
  }

  test("an input over the row's cap is refused before any read", async () => {
    const h = harness({ row: synthBoundRow(3, synthBound({ maxInputBytes: 5 })) });
    rejectedWith(await h.exec.execute(NESTED), PREPARE_REFUSALS.inputTooLarge);
    expect(h.dispatched).toEqual([]);
  });

  test("a non-object input is refused before any read", async () => {
    const h = harness();
    const r = await h.exec.execute({ type: "iac.terraform.apply", payload: { input: "text" } });
    rejectedWith(r, PREPARE_REFUSALS.notObject);
    expect(h.dispatched).toEqual([]);
  });

  test("an action of a bound type naming another tool is refused", async () => {
    const h = harness();
    const r = await h.exec.execute({
      type: "iac.terraform.apply",
      payload: { mcpToolId: "iac_something_else", input: { dir: DIR } },
    });
    rejectedWith(r, BOUND_ROW_MISMATCH_REASON);
    expect(h.dispatched).toEqual([]);
  });

  test("a sibling non-bound row of the same type cannot ride the bound type", async () => {
    const sibling = withPreview(makeRow("sibling_apply", "iac.terraform.apply", "write", 3), {
      target: "{dir}",
      summary: "x",
      fields: [textField("dir")],
    });
    const h = harness({ extraRows: [sibling] });
    const r = await h.exec.execute({
      type: "iac.terraform.apply",
      payload: { mcpToolId: "iac_sibling_apply", input: { dir: DIR } },
    });
    rejectedWith(r, BOUND_ROW_MISMATCH_REASON);
    expect(h.dispatched).toEqual([]);
  });
});

describe("a bound row never reaches dispatch except through execute() (fix 1 / D42(e))", () => {
  test("the public gate() refuses a bound row: audited, ledgered blocked, nothing dispatched", async () => {
    const h = harness();
    const r = await h.exec.gate(NESTED);
    rejectedWith(r as ActionResult, BOUND_VIA_GATE_REASON);
    expect(h.dispatched).toEqual([]);
    expect(h.prompts).toEqual([]);
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]?.hitlStatus).toBe("rejected");
    expect(h.egress[0]?.resultStatus).toBe("blocked");
  });

  test("a bound row whose action type needs no approval is refused (fail closed)", async () => {
    const plain = withBound(
      withPreview(makeRow("plain_bound", "iac.plain.apply", "write", 3), {
        target: "{dir}",
        summary: "x",
        fields: [textField("dir")],
      }),
      synthBound(),
      SYNTH_PREPARE_IDS,
    );
    const h = harness({ row: plain });
    const r = await h.exec.execute({ type: "iac.plain.apply", payload: { dir: DIR } });
    rejectedWith(r, BOUND_NOT_HITL_REASON);
    expect(h.dispatched).toEqual([]);
  });
});
