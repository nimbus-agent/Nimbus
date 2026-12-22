import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IAC_LIMITS } from "../connectors/connector-writes/iac-limits.ts";
import {
  nodeSettleFs,
  type SettleFs,
  settleTerraformPlan,
  type TerraformSettleOps,
} from "./iac-settle.ts";
import { PREPARE_REFUSALS, PrepareRefusedError } from "./prepare-step.ts";
import {
  honestShow,
  ops,
  PLAN_BYTES,
  PLAN_ID,
  PLAN_JSON,
  refusal,
  setupIacSettleTests,
  sha,
} from "./testing/iac-settle.test-helpers.ts";

const fixture = setupIacSettleTests();
const { writePlan, request } = fixture;

describe("settleTerraformPlan: the show step is verified, never trusted", () => {
  const withShow = (show: TerraformSettleOps["show"]) => ops({ show });

  test("a show reply whose hash differs from the gateway's own is refused", async () => {
    const out = settleTerraformPlan(
      withShow(() =>
        Promise.resolve({ planJson: JSON.stringify(PLAN_JSON), planSha256: "0".repeat(64) }),
      ),
      request(writePlan()),
    );
    expect(await refusal(out)).toBe(PREPARE_REFUSALS.unbound);
  });

  test("a show reply that is not an object, or whose hash is not a string, is refused", async () => {
    for (const reply of [null, "x", [], { planJson: "{}" }, { planJson: "{}", planSha256: 5 }]) {
      expect(
        await refusal(
          settleTerraformPlan(
            withShow(() => Promise.resolve(reply)),
            request(writePlan()),
          ),
        ),
      ).toBe(PREPARE_REFUSALS.unbound);
      mkdirSync(join(fixture.staging, PLAN_ID), { recursive: true });
    }
  });

  test.each([
    ["planJson not a string", { planJson: { a: 1 } }],
    ["planJson not JSON", { planJson: "terraform: not json" }],
    ["planJson a JSON array", { planJson: "[]" }],
    [
      "planJson an unknown format_version",
      { planJson: JSON.stringify({ ...PLAN_JSON, format_version: "2.0" }) },
    ],
    ["an errored plan", { planJson: JSON.stringify({ ...PLAN_JSON, errored: true }) }],
  ])("%s -> unshowable", async (_n, patch) => {
    const p = writePlan();
    const out = settleTerraformPlan(
      withShow(() =>
        Promise.resolve({ planJson: "", planSha256: sha(PLAN_BYTES), ...(patch as object) }),
      ),
      request(p),
    );
    expect(await refusal(out)).toBe(PREPARE_REFUSALS.unshowable);
  });

  test("planJson over the 4 MiB cap is refused before it is parsed", async () => {
    const out = settleTerraformPlan(
      withShow(() => Promise.resolve({ planJson: "x".repeat(100), planSha256: sha(PLAN_BYTES) })),
      request(writePlan()),
      { maxPlanJsonBytes: 99 },
    );
    expect(await refusal(out)).toBe(PREPARE_REFUSALS.unshowable);
    expect(IAC_LIMITS.maxPlanJsonBytes).toBe(4 * 1024 * 1024);
  });

  test("a plan over 500 changes, or a text over the cap, is refused with diffTooLarge", async () => {
    const many = {
      ...PLAN_JSON,
      resource_changes: Array.from({ length: 501 }, (_, i) => ({
        address: `a.r${String(i)}`,
        type: "t",
        provider_name: "p",
        change: { actions: ["create"] },
      })),
    };
    expect(
      await refusal(settleTerraformPlan(ops({ show: honestShow([], many) }), request(writePlan()))),
    ).toBe(PREPARE_REFUSALS.diffTooLarge);
  });

  test("a show failure that is a PrepareRefusedError keeps its own reason", async () => {
    const out = settleTerraformPlan(
      withShow(() => Promise.reject(new PrepareRefusedError(PREPARE_REFUSALS.timeout))),
      request(writePlan()),
    );
    expect(await refusal(out)).toBe(PREPARE_REFUSALS.timeout);
  });

  test("any other failure is the fixed settleFailed, and the error text goes nowhere", async () => {
    const out = settleTerraformPlan(
      withShow(() => Promise.reject(new Error("SECRET-PATH /home/x/credentials"))),
      request(writePlan()),
    );
    const reason = await refusal(out);
    expect(reason).toBe(PREPARE_REFUSALS.settleFailed);
    expect(reason).not.toContain("SECRET");
  });

  test.each(["hash mismatch", "unshowable", "show failure"])(
    "after a refusal (%s) the moved plan and the staging directory are gone",
    async (kind) => {
      const show: TerraformSettleOps["show"] =
        kind === "hash mismatch"
          ? () => Promise.resolve({ planJson: "{}", planSha256: "0".repeat(64) })
          : kind === "unshowable"
            ? () => Promise.resolve({ planJson: "nope", planSha256: sha(PLAN_BYTES) })
            : () => Promise.reject(new Error("boom"));
      await refusal(settleTerraformPlan(withShow(show), request(writePlan())));
      expect(existsSync(fixture.staging)).toBe(false);
      expect(existsSync(fixture.approvedRoot) ? readdirCount(fixture.approvedRoot) : 0).toBe(0);
    },
  );
});

function readdirCount(dir: string): number {
  return readdirSync(dir).length;
}

describe("settleTerraformPlan: the filesystem after the move is re-checked", () => {
  const swap = (patch: Partial<SettleFs>): SettleFs => ({ ...nodeSettleFs(), ...patch });

  test("a moved file that stats as a link is refused", async () => {
    const real = nodeSettleFs();
    let calls = 0;
    const fs = swap({
      lstat: async (p) => {
        const st = await real.lstat(p);
        calls += 1;
        // the first lstat is the staging file; the second is the moved file
        return st !== undefined && calls >= 2 ? { ...st, isSymbolicLink: true } : st;
      },
    });
    expect(await refusal(settleTerraformPlan(ops({ fs }), request(writePlan())))).toBe(
      PREPARE_REFUSALS.unbound,
    );
  });

  test("a moved file that is gone is refused", async () => {
    const real = nodeSettleFs();
    let calls = 0;
    const fs = swap({
      lstat: async (p) => {
        calls += 1;
        return calls >= 2 ? undefined : real.lstat(p);
      },
    });
    expect(await refusal(settleTerraformPlan(ops({ fs }), request(writePlan())))).toBe(
      PREPARE_REFUSALS.unbound,
    );
  });

  test("bytes read back over the cap are refused", async () => {
    const fs = swap({ readFile: async () => new Uint8Array(PLAN_BYTES.length + 10) });
    expect(
      await refusal(
        settleTerraformPlan(ops({ fs }), request(writePlan()), {
          maxPlanFileBytes: PLAN_BYTES.length,
        }),
      ),
    ).toBe(PREPARE_REFUSALS.unbound);
  });

  test("a filesystem error is the fixed settleFailed", async () => {
    const fs = swap({
      move: () => Promise.reject(new Error("EXDEV /secret/location")),
    });
    const reason = await refusal(settleTerraformPlan(ops({ fs }), request(writePlan())));
    expect(reason).toBe(PREPARE_REFUSALS.settleFailed);
  });
});

describe("nodeSettleFs", () => {
  test("move falls back to copy and unlink across devices, and rethrows other errors", async () => {
    const a = join(fixture.root, "a.bin");
    const b = join(fixture.root, "b.bin");
    writeFileSync(a, PLAN_BYTES);
    const exdev = Object.assign(new Error("cross-device"), { code: "EXDEV" });
    await nodeSettleFs({ rename: () => Promise.reject(exdev) }).move(a, b);
    expect(existsSync(a)).toBe(false);
    expect(readFileSync(b).equals(PLAN_BYTES)).toBe(true);
    // A fresh source for the second case: re-writing `a` after checking it reads as a race.
    const a2 = join(fixture.root, "a-eperm.bin");
    writeFileSync(a2, PLAN_BYTES);
    const eperm = Object.assign(new Error("denied"), { code: "EPERM" });
    await expect(
      nodeSettleFs({ rename: () => Promise.reject(eperm) }).move(a2, join(fixture.root, "c")),
    ).rejects.toThrow("denied");
    expect(existsSync(a2)).toBe(true);
  });

  test("the copy fallback never overwrites an existing destination", async () => {
    const a = join(fixture.root, "a2.bin");
    const b = join(fixture.root, "b2.bin");
    writeFileSync(a, PLAN_BYTES);
    writeFileSync(b, "existing");
    const exdev = Object.assign(new Error("cross-device"), { code: "EXDEV" });
    await expect(
      nodeSettleFs({ rename: () => Promise.reject(exdev) }).move(a, b),
    ).rejects.toThrow();
    expect(readFileSync(b, "utf8")).toBe("existing");
  });

  test("mkdirNew refuses an existing directory", async () => {
    const fs = nodeSettleFs();
    const d = join(fixture.root, "new-dir");
    await fs.mkdirNew(d);
    await expect(fs.mkdirNew(d)).rejects.toThrow();
  });

  test("lstat is undefined for a missing path", async () => {
    expect(await nodeSettleFs().lstat(join(fixture.root, "nope"))).toBeUndefined();
  });

  test("removeTree on a missing path is a no-op", async () => {
    await expect(nodeSettleFs().removeTree(join(fixture.root, "nope"))).resolves.toBeUndefined();
  });
});
