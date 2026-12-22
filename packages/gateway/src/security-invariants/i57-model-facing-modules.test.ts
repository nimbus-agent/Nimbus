import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";

/** The modules `engine/agent.ts` and the write door are built from. */
const MODEL_FACING_MODULES = [
  "packages/gateway/src/engine/agent/index-tools.ts",
  "packages/gateway/src/engine/agent/lookup-tools.ts",
  "packages/gateway/src/engine/agent/session-memory-tools.ts",
  "packages/gateway/src/engine/connector-write-agent-tools/description.ts",
];

describe("I57 - the model's own modules reach no incident action", () => {
  test.each(MODEL_FACING_MODULES)(
    "%s names no remediation, engine proposal, runbook or post-mortem",
    async (rel) => {
      const src = await read(rel);
      expect(src).not.toContain("remediation.ts");
      expect(src).not.toContain("engineProposal");
      expect(src).not.toContain("buildRemediationExecutor");
      expect(src).not.toContain("REMEDIATION_CATALOG");
      expect(src).not.toContain("runbook/");
      expect(stripComments(src)).not.toMatch(/postmortem/i);
    },
  );
});
