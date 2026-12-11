// Phase 8 S5c: the production capabilities' Terraform settle adds `Cost (Infracost)` after S5b's
// `Cost context` only when the owner chose Infracost, and never changes what is approved. A sibling of
// the size-baselined `registry.test.ts`.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IacCostEstimator } from "../config/iac-toml.ts";
import type { InfracostResult } from "./iac-infracost-parse.ts";
import type { IacHost } from "./lazy-mesh/iac-runner.ts";
import { buildBoundWriteCapabilities } from "./registry.ts";

const PLAN_ID = "0123456789abcdef0123456789abcdef";
const BYTES = Buffer.from("plan-bytes");
const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const PLAN_JSON = JSON.stringify({
  format_version: "1.2",
  terraform_version: "1.9.5",
  resource_changes: [
    {
      address: "aws_instance.web",
      type: "aws_instance",
      provider_name: "registry.terraform.io/hashicorp/aws",
      change: { actions: ["create"], before: null, after: { ami: "b" } },
    },
  ],
});

let root: string;
let staging: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "iac-infracost-settle-"));
  staging = join(root, "staging");
  mkdirSync(join(staging, PLAN_ID), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

interface Spy {
  readonly seen: string[];
  host: IacHost;
}

function spyHost(
  estimator: IacCostEstimator | undefined,
  reply: () => Promise<InfracostResult> = async () => ({ kind: "estimate", text: "monthly $9.00" }),
): Spy {
  const seen: string[] = [];
  const host: IacHost = {
    preflight: async () => ({ ok: true as const, release: () => undefined }),
    recheckGit: () => undefined,
    terraformRunDirs: () => ({ stagingDir: staging, approvedRoot: join(root, "approved") }),
    costContext: () => "EC2 (1 created): no history",
    infracost: async (json) => {
      seen.push(json);
      return reply();
    },
    ...(estimator === undefined ? {} : { costEstimator: () => estimator }),
  };
  return { seen, host };
}

async function settle(host: IacHost, opts: { row?: string; driftCheck?: boolean } = {}) {
  // The settler moves the run's staging dir away, so each settle stages its own.
  mkdirSync(join(staging, PLAN_ID), { recursive: true });
  const planFile = join(staging, PLAN_ID, "plan.tfplan");
  writeFileSync(planFile, BYTES);
  return buildBoundWriteCapabilities(host).settle(opts.row ?? "iac_terraform_apply", {
    settle: "iac-terraform",
    input: { workingDirectory: "/srv/infra" },
    workingDirectory: "/srv/infra",
    reply: { planId: PLAN_ID, planFile, planSha256: "f".repeat(64), hasChanges: true },
    showPlan: async () => ({ planJson: PLAN_JSON, planSha256: sha(BYTES) }),
    ...(opts.driftCheck === true ? { driftCheck: true } : {}),
  });
}

describe("the Terraform settle with [iac] cost_estimator (Phase 8 S5c)", () => {
  test("history, or no estimator: no field and no Infracost call", async () => {
    for (const e of ["history", undefined] as const) {
      const spy = spyHost(e);
      const out = await settle(spy.host);
      expect(out.fields.map((f) => f.label)).not.toContain("Cost (Infracost)");
      expect(spy.seen).toEqual([]);
      await out.cleanup();
    }
  });

  test("infracost: the field follows Cost context, priced from the verified JSON", async () => {
    const spy = spyHost("infracost");
    const out = await settle(spy.host);
    const labels = out.fields.map((f) => f.label);
    expect(labels.slice(-2)).toEqual(["Cost context", "Cost (Infracost)"]);
    expect(out.fields.at(-1)?.value).toBe("monthly $9.00");
    expect(spy.seen).toEqual([PLAN_JSON]);
    await out.cleanup();
  });

  test("the approved values, the plan and its hash are identical with and without the field", async () => {
    const off = await settle(spyHost("history").host);
    await off.cleanup();
    const on = await settle(spyHost("infracost").host);
    await on.cleanup();
    expect(on.plan).toEqual(off.plan as NonNullable<typeof off.plan>);
    expect(on.plan?.sha256).toBe(off.plan?.sha256 as string);
    expect(Object.keys(on.values)).toEqual(Object.keys(off.values));
    expect(on.values["planSha256"]).toBe(off.values["planSha256"] as string);
    expect(on.fields.slice(0, -1)).toEqual([...off.fields]);
  });

  test("a drift check never runs Infracost", async () => {
    const spy = spyHost("infracost");
    const out = await settle(spy.host, { driftCheck: true });
    expect(spy.seen).toEqual([]);
    expect(out.fields.map((f) => f.label)).not.toContain("Cost (Infracost)");
    await out.cleanup();
  });

  test("a runner throw is a reason field; the approval still settles", async () => {
    const spy = spyHost("infracost", async () => {
      throw new Error("boom");
    });
    const out = await settle(spy.host);
    expect(out.fields.at(-1)).toEqual({
      label: "Cost (Infracost)",
      value: "not shown: Infracost could not run",
    });
    await out.cleanup();
  });

  test("the estimator is read per approval", async () => {
    let e: IacCostEstimator = "history";
    const spy = spyHost("history");
    const host: IacHost = { ...spy.host, costEstimator: () => e };
    await (await settle(host)).cleanup();
    expect(spy.seen).toHaveLength(0);
    e = "infracost";
    const out = await settle(host);
    expect(spy.seen).toHaveLength(1);
    await out.cleanup();
  });
});
