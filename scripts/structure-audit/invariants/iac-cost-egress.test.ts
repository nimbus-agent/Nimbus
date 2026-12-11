import { describe, expect, test } from "bun:test";
import { checkIacDiscard } from "../check-nimbus-invariants.ts";
import type { FileEntry } from "./_shared.ts";
import { checkIacCostAppenderConfinement } from "./iac-cost-egress.ts";

const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
const APPENDER = "packages/gateway/src/egress/iac-cost-egress.ts";
const RUNNER = "packages/gateway/src/connectors/lazy-mesh/iac-cost-runner.ts";
const OTHER = "packages/gateway/src/connectors/registry.ts";

describe("D22 (iac-cost): recordIacCostEgress is named only by its appender and the runner", () => {
  test("the control: the appender and the runner are clean", () => {
    expect(
      checkIacCostAppenderConfinement([
        file(APPENDER, "export function recordIacCostEgress() {}"),
        file(RUNNER, "recordIacCostEgress(db, { runId, now });"),
      ]),
    ).toEqual([]);
  });

  test("FAILS when another file names it; a comment or a test file does not count", () => {
    const v = checkIacCostAppenderConfinement([file(OTHER, "recordIacCostEgress(db, x);")]);
    expect(v.map((e) => [e.rule, e.file, e.line])).toEqual([
      ["iac-cost-appender-confined", OTHER, 1],
    ]);
    expect(checkIacCostAppenderConfinement([file(OTHER, "// recordIacCostEgress")])).toEqual([]);
    expect(
      checkIacCostAppenderConfinement([
        file(`${OTHER.slice(0, -3)}.test.ts`, "recordIacCostEgress();"),
      ]),
    ).toEqual([]);
  });
});

describe("D43(d): the com.nimbus.iac- prefix is allowed in the Infracost runner", () => {
  test("the runner may name com.nimbus.iac-cost.; another file may not", () => {
    const rules = (files: FileEntry[]): string[] => checkIacDiscard(files).map((v) => v.rule);
    const body = 'const POLICY_PREFIX = "com.nimbus.iac-cost.";';
    expect(rules([file(RUNNER, body)])).not.toContain("iac-spawn-confined");
    expect(rules([file(OTHER, body)])).toContain("iac-spawn-confined");
  });
});
