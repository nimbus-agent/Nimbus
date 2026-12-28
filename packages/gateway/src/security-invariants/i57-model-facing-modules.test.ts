import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read, readDirFiles } from "../../test/helpers/security-invariants.ts";

/** The modules `engine/agent.ts` and the write door are built from: every file of their folders. */
const FOLDERS = [
  "packages/gateway/src/engine/agent",
  "packages/gateway/src/engine/connector-write-agent-tools",
];
const MODEL_FACING_MODULES = (
  await Promise.all(
    FOLDERS.map(async (dir) => (await readDirFiles(dir)).map((f) => `${dir}/${f.rel}`)),
  )
).flat();

describe("I57 - the model's own modules reach no incident action", () => {
  test("both folders are found", () => {
    for (const dir of FOLDERS) {
      expect(MODEL_FACING_MODULES.some((m) => m.startsWith(`${dir}/`))).toBe(true);
    }
  });

  test.each(MODEL_FACING_MODULES)(
    "%s names no remediation, engine proposal, runbook or post-mortem",
    async (rel) => {
      const src = await read(rel);
      expect(src).not.toContain("remediation.ts");
      expect(src).not.toContain("remediation/");
      expect(src).not.toContain("engineProposal");
      expect(src).not.toContain("buildRemediationExecutor");
      expect(src).not.toContain("REMEDIATION_CATALOG");
      expect(src).not.toContain("runbook/");
      expect(stripComments(src)).not.toMatch(/postmortem/i);
    },
  );
});
