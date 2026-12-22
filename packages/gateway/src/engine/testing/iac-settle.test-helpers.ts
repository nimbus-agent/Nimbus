import { afterEach, beforeEach } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TerraformSettleOps } from "../iac-settle.ts";
import { nodeSettleFs, type settleTerraformPlan } from "../iac-settle.ts";
import { PrepareRefusedError } from "../prepare-step.ts";

export const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
export const PLAN_BYTES = Buffer.from("not-a-real-plan-file-just-bytes\u0000\u0001");
export const PLAN_ID = "0123456789abcdef0123456789abcdef";
export const WORKDIR = join(tmpdir(), "wd-not-touched");

// A settled plan directory is 0o500 (the applying child may only read it), so on POSIX its
// entries cannot be unlinked until it is writable again. Restore owner write on every directory
// under the temp root, never following a link, before removing it.
export function makeTreeRemovable(dir: string): void {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  chmodSync(dir, 0o700);
  for (const name of readdirSync(dir)) {
    const child = join(dir, name);
    if (lstatSync(child).isDirectory()) makeTreeRemovable(child);
  }
}

export const mkReply = (planFile: string, over: Record<string, unknown> = {}) => ({
  planId: PLAN_ID,
  planFile,
  planSha256: sha("what the planning child CLAIMS"),
  hasChanges: true,
  ...over,
});

/** Documented `terraform show -json` shape (see iac-plan-preview.test.ts for provenance). */
export const PLAN_JSON = {
  format_version: "1.2",
  terraform_version: "1.9.5",
  applyable: true,
  errored: false,
  resource_changes: [
    {
      address: "aws_s3_bucket.b",
      type: "aws_s3_bucket",
      provider_name: "registry.terraform.io/hashicorp/aws",
      change: { actions: ["create"], before: null, after: { bucket: "b" } },
    },
    {
      address: "aws_instance.i",
      type: "aws_instance",
      provider_name: "registry.terraform.io/hashicorp/aws",
      change: { actions: ["delete", "create"], before: { ami: "a" }, after: { ami: "b" } },
    },
  ],
};

export interface ShowCall {
  readonly workingDirectory: string;
  readonly planFile: string;
}

/** An honest fake of the show child: it hashes the file it is handed, as the connector does. */
export function honestShow(
  calls: ShowCall[],
  plan: unknown = PLAN_JSON,
): TerraformSettleOps["show"] {
  return (args) => {
    calls.push(args);
    return Promise.resolve({
      planJson: JSON.stringify(plan),
      planSha256: sha(readFileSync(args.planFile)),
    });
  };
}

export async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof PrepareRefusedError) return e.reason;
    throw e;
  }
  throw new Error("expected a PrepareRefusedError");
}

let nextRun = 0;

function runId(): string {
  nextRun += 1;
  return `run${String(nextRun).padStart(29, "0")}`;
}

export function ops(over: Partial<TerraformSettleOps> = {}): TerraformSettleOps {
  return {
    fs: nodeSettleFs(),
    show: honestShow([]),
    randomHex: runId,
    ...over,
  };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupIacSettleTests() {
  let root: string;

  let staging: string;

  let approvedRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "iac-settle-"));
    staging = join(root, "staging", "run1");
    approvedRoot = join(root, "approved");
    mkdirSync(join(staging, PLAN_ID), { recursive: true });
  });

  afterEach(() => {
    makeTreeRemovable(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function writePlan(name = "plan.tfplan", bytes: Uint8Array = PLAN_BYTES): string {
    const p = join(staging, PLAN_ID, name);
    writeFileSync(p, bytes);
    return p;
  }

  const request = (
    planFile: string,
    over: Partial<Parameters<typeof settleTerraformPlan>[1]> = {},
  ): Parameters<typeof settleTerraformPlan>[1] => ({
    destroy: false,
    workingDirectory: WORKDIR,
    reply: mkReply(planFile),
    stagingDir: staging,
    approvedRoot,
    ...over,
  });

  return {
    get root() {
      return root;
    },
    get staging() {
      return staging;
    },
    get approvedRoot() {
      return approvedRoot;
    },
    writePlan,
    request,
  };
}
