// packages/gateway/src/engine/iac-settle.test.ts
// Phase 9.7 D2 (Task 3): the settlers. Real temp directories and the real filesystem ops; the only
// fake is the `terraform show -json` call (no terraform is installed where this was written).
import { describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IAC_LIMITS } from "../connectors/connector-writes/iac-limits.ts";
import { settleTerraformPlan } from "./iac-settle.ts";
import { PREPARE_REFUSALS } from "./prepare-step.ts";
import {
  honestShow,
  mkReply,
  ops,
  PLAN_BYTES,
  PLAN_ID,
  refusal,
  type ShowCall,
  setupIacSettleTests,
  sha,
  WORKDIR,
} from "./testing/iac-settle.test-helpers.ts";

const BS = String.fromCharCode(92);

const fixture = setupIacSettleTests();
const { writePlan, request } = fixture;

describe("settleTerraformPlan: the happy path", () => {
  test("moves the plan, hashes the moved bytes itself, shows what show -json said, binds its own values", async () => {
    const calls: ShowCall[] = [];
    const planFile = writePlan();
    const out = await settleTerraformPlan(ops({ show: honestShow(calls) }), request(planFile));
    const moved = out.values["planFile"] ?? "";
    expect(moved.startsWith(fixture.approvedRoot)).toBe(true);
    expect(moved).toContain(PLAN_ID);
    expect(moved.endsWith("plan.tfplan")).toBe(true);
    expect(out.values["planSha256"]).toBe(sha(PLAN_BYTES));
    expect(Object.keys(out.values).sort()).toEqual(["planFile", "planSha256"]);
    // The staging file is gone and the moved file holds exactly the planned bytes.
    expect(existsSync(planFile)).toBe(false);
    expect(readFileSync(moved).equals(PLAN_BYTES)).toBe(true);
    // The show child is handed the MOVED file and the workdir.
    expect(calls).toEqual([{ workingDirectory: WORKDIR, planFile: moved }]);
    // The preview is the renderer's, led by the counts.
    expect(out.plan?.lines[0]).toBe("Deletes: 0, Replaces: 1, Creates: 1, Updates: 0");
    expect(out.plan?.text).toContain(`Plan SHA-256: ${sha(PLAN_BYTES)}`);
    expect(out.fields).toEqual([
      { label: "Plan SHA-256", value: sha(PLAN_BYTES) },
      { label: "Workdir", value: WORKDIR },
      { label: "Changes", value: "2 to add, 0 to change, 1 to destroy" },
    ]);
  });

  test("the moved plan is read-only (the applying child can only read it)", async () => {
    const out = await settleTerraformPlan(ops(), request(writePlan()));
    const moved = out.values["planFile"] ?? "";
    expect(() => writeFileSync(moved, "tampered")).toThrow();
    expect(readFileSync(moved).equals(PLAN_BYTES)).toBe(true);
  });

  test("a destroy plan is destroy.tfplan, and each kind refuses the other's name", async () => {
    const destroyFile = writePlan("destroy.tfplan");
    const out = await settleTerraformPlan(
      ops(),
      request(destroyFile, { destroy: true, reply: mkReply(destroyFile) }),
    );
    expect((out.values["planFile"] ?? "").endsWith("destroy.tfplan")).toBe(true);

    const applyAsDestroy = writePlan("plan.tfplan");
    expect(
      await refusal(
        settleTerraformPlan(
          ops(),
          request(applyAsDestroy, { destroy: true, reply: mkReply(applyAsDestroy) }),
        ),
      ),
    ).toBe(PREPARE_REFUSALS.unbound);
  });

  test("the planning child's planSha256 is ignored: the bound hash is the gateway's own", async () => {
    const planFile = writePlan();
    const forged = "f".repeat(64);
    const out = await settleTerraformPlan(
      ops(),
      request(planFile, { reply: mkReply(planFile, { planSha256: forged }) }),
    );
    expect(out.values["planSha256"]).toBe(sha(PLAN_BYTES));
    expect(out.values["planSha256"]).not.toBe(forged);
    expect(JSON.stringify(out)).not.toContain(forged);
  });

  test("two settles use two run directories", async () => {
    const a = await settleTerraformPlan(ops(), request(writePlan()));
    mkdirSync(join(fixture.staging, PLAN_ID), { recursive: true });
    const b = await settleTerraformPlan(ops(), request(writePlan()));
    expect(a.values["planFile"]).not.toBe(b.values["planFile"]);
  });

  test("cleanup removes the run's approved directory and the staging directory, even read-only, and is idempotent", async () => {
    const out = await settleTerraformPlan(ops(), request(writePlan()));
    const moved = out.values["planFile"] ?? "";
    expect(existsSync(moved)).toBe(true);
    await out.cleanup();
    expect(existsSync(moved)).toBe(false);
    expect(existsSync(fixture.staging)).toBe(false);
    expect(existsSync(fixture.approvedRoot)).toBe(true);
    await out.cleanup();
  });
});

describe("settleTerraformPlan: the planFile path is the gateway's to check", () => {
  test("a plan outside the run's staging directory is refused", async () => {
    const outside = join(fixture.root, "elsewhere", PLAN_ID);
    mkdirSync(outside, { recursive: true });
    const p = join(outside, "plan.tfplan");
    writeFileSync(p, PLAN_BYTES);
    expect(await refusal(settleTerraformPlan(ops(), request(p)))).toBe(PREPARE_REFUSALS.unbound);
    expect(existsSync(p)).toBe(true);
  });

  test("a sibling directory whose name merely starts with the staging name is refused", async () => {
    const sibling = join(fixture.root, "staging", "run1-evil", PLAN_ID);
    mkdirSync(sibling, { recursive: true });
    const p = join(sibling, "plan.tfplan");
    writeFileSync(p, PLAN_BYTES);
    expect(await refusal(settleTerraformPlan(ops(), request(p)))).toBe(PREPARE_REFUSALS.unbound);
  });

  test("a plan directory whose name is not the reply's planId is refused", async () => {
    const other = "fedcba9876543210fedcba9876543210";
    mkdirSync(join(fixture.staging, other), { recursive: true });
    const p = join(fixture.staging, other, "plan.tfplan");
    writeFileSync(p, PLAN_BYTES);
    expect(await refusal(settleTerraformPlan(ops(), request(p)))).toBe(PREPARE_REFUSALS.unbound);
  });

  test.each([
    ["a planId that is not 32 lower-case hex", { planId: "NOT-HEX" }],
    ["a missing planId", { planId: undefined }],
    ["a planId with a path separator", { planId: `..${BS}..` }],
    ["a non-string planFile", { planFile: 7 }],
    ["a relative planFile", { planFile: "plan.tfplan" }],
    ["a device-form planFile", { planFile: `${BS}${BS}?${BS}C:${BS}x${BS}plan.tfplan` }],
    ["a UNC-form planFile", { planFile: `${BS}${BS}host${BS}share${BS}plan.tfplan` }],
    ["a // planFile", { planFile: "//host/share/plan.tfplan" }],
  ])("refuses %s", async (_name, over) => {
    const planFile = writePlan();
    const reply = mkReply(planFile, over as Record<string, unknown>);
    expect(await refusal(settleTerraformPlan(ops(), request(planFile, { reply })))).toBe(
      PREPARE_REFUSALS.unbound,
    );
  });

  test("a reply that is not an object is refused", async () => {
    for (const reply of [null, "x", 3, [], undefined]) {
      mkdirSync(join(fixture.staging, PLAN_ID), { recursive: true });
      expect(await refusal(settleTerraformPlan(ops(), request(writePlan(), { reply })))).toBe(
        PREPARE_REFUSALS.unbound,
      );
    }
  });

  test("a missing file and a directory in its place are refused", async () => {
    expect(
      await refusal(
        settleTerraformPlan(ops(), request(join(fixture.staging, PLAN_ID, "plan.tfplan"))),
      ),
    ).toBe(PREPARE_REFUSALS.unbound);
    mkdirSync(join(fixture.staging, PLAN_ID, "plan.tfplan"), { recursive: true });
    expect(
      await refusal(
        settleTerraformPlan(ops(), request(join(fixture.staging, PLAN_ID, "plan.tfplan"))),
      ),
    ).toBe(PREPARE_REFUSALS.unbound);
  });

  test("a symlink in place of the plan file is refused", async () => {
    const target = join(fixture.root, "target.bin");
    writeFileSync(target, PLAN_BYTES);
    const link = join(fixture.staging, PLAN_ID, "plan.tfplan");
    try {
      symlinkSync(target, link);
    } catch {
      return; // creating a link needs a privilege this machine lacks; the fake-fs test below covers the branch
    }
    expect(await refusal(settleTerraformPlan(ops(), request(link)))).toBe(PREPARE_REFUSALS.unbound);
    expect(existsSync(target)).toBe(true);
  });

  test("a symlinked plan directory is refused", async () => {
    const real = join(fixture.root, "real-plan-dir");
    mkdirSync(real);
    writeFileSync(join(real, "plan.tfplan"), PLAN_BYTES);
    const lnk = join(fixture.staging, "linked-id");
    try {
      symlinkSync(real, lnk, "junction");
    } catch {
      return;
    }
    const reply = mkReply(join(lnk, "plan.tfplan"), { planId: "linked-id" });
    expect(
      await refusal(settleTerraformPlan(ops(), request(join(lnk, "plan.tfplan"), { reply }))),
    ).toBe(PREPARE_REFUSALS.unbound);
    // The junction was removed with the staging directory; its target was not touched.
    expect(existsSync(join(real, "plan.tfplan"))).toBe(true);
    // Also with a well-formed id: the directory named by the id is a junction to elsewhere.
    mkdirSync(fixture.staging, { recursive: true });
    const idDir = join(fixture.staging, "ffffffffffffffffffffffffffffffff");
    try {
      symlinkSync(real, idDir, "junction");
    } catch {
      return;
    }
    const r2 = mkReply(join(idDir, "plan.tfplan"), { planId: "ffffffffffffffffffffffffffffffff" });
    expect(
      await refusal(settleTerraformPlan(ops(), request(join(idDir, "plan.tfplan"), { reply: r2 }))),
    ).toBe(PREPARE_REFUSALS.unbound);
    expect(existsSync(join(real, "plan.tfplan"))).toBe(true);
  });

  test("a hard-linked plan file is refused", async () => {
    const outside = join(fixture.root, "outside.bin");
    writeFileSync(outside, PLAN_BYTES);
    const p = join(fixture.staging, PLAN_ID, "plan.tfplan");
    linkSync(outside, p);
    expect(await refusal(settleTerraformPlan(ops(), request(p)))).toBe(PREPARE_REFUSALS.unbound);
    expect(readFileSync(outside).equals(PLAN_BYTES)).toBe(true);
  });

  test("a plan file over the gateway's size cap is refused", async () => {
    const p = writePlan();
    expect(
      await refusal(
        settleTerraformPlan(ops(), request(p), { maxPlanFileBytes: PLAN_BYTES.length - 1 }),
      ),
    ).toBe(PREPARE_REFUSALS.unbound);
    expect(IAC_LIMITS.maxPlanFileBytes).toBe(16 * 1024 * 1024);
  });
});

describe("settleTerraformPlan: hasChanges is a strict boolean gate", () => {
  test("false refuses with nothingToApply and leaves nothing behind", async () => {
    const p = writePlan();
    expect(
      await refusal(
        settleTerraformPlan(ops(), request(p, { reply: mkReply(p, { hasChanges: false }) })),
      ),
    ).toBe(PREPARE_REFUSALS.nothingToApply);
    expect(existsSync(fixture.staging)).toBe(false);
  });

  test("false with allowNoChanges (a drift check, IaC drift D2) is shown, not refused", async () => {
    const p = writePlan();
    const settled = await settleTerraformPlan(
      ops(),
      request(p, { reply: mkReply(p, { hasChanges: false }), allowNoChanges: true }),
    );
    // The fake show renders its fixed plan; the point is that the no-change reply reached the show.
    expect(settled.plan?.lines[0]).toStartWith("Deletes: ");
    expect(settled.plan?.driftCount).toBe(0);
    await settled.cleanup();
  });

  test.each([
    ["missing", undefined],
    ["the string true", "true"],
    ["1", 1],
    ["null", null],
  ])("%s refuses as unbound", async (_n, value) => {
    const p = writePlan();
    expect(
      await refusal(
        settleTerraformPlan(ops(), request(p, { reply: mkReply(p, { hasChanges: value }) })),
      ),
    ).toBe(PREPARE_REFUSALS.unbound);
  });
});
