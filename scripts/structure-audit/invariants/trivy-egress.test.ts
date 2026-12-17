import { describe, expect, test } from "bun:test";
import {
  RULE_ANCHORS,
  checkTrivyAppenderConfinement as viaFacade,
} from "../check-nimbus-invariants.ts";
import type { FileEntry } from "./_shared.ts";
import { checkTrivyAppenderConfinement } from "./trivy-egress.ts";

const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
const APPENDER = "packages/gateway/src/egress/trivy-egress.ts";
const RUNNER = "packages/gateway/src/connectors/lazy-mesh/trivy-runner.ts";
const OTHER = "packages/gateway/src/connectors/trivy/trivy-syncable.ts";

describe("D22 (trivy): recordTrivyDbEgress is named only by its appender and the runner", () => {
  test("the control: the appender and the runner are clean", () => {
    expect(
      checkTrivyAppenderConfinement([
        file(APPENDER, "export function recordTrivyDbEgress() {}"),
        file(RUNNER, "recordTrivyDbEgress(db, { runId, now });"),
      ]),
    ).toEqual([]);
  });

  test("FAILS when another file names it; a comment or a test file does not count", () => {
    const v = checkTrivyAppenderConfinement([
      file(OTHER, "const a = 1;\nrecordTrivyDbEgress(db, x);"),
    ]);
    expect(v.map((e) => [e.rule, e.file, e.line, e.snippet])).toEqual([
      ["trivy-appender-confined", OTHER, 2, "recordTrivyDbEgress(db, x);"],
    ]);
    expect(checkTrivyAppenderConfinement([file(OTHER, "// recordTrivyDbEgress")])).toEqual([]);
    expect(
      checkTrivyAppenderConfinement([
        file(`${OTHER.slice(0, -3)}.test.ts`, "recordTrivyDbEgress();"),
      ]),
    ).toEqual([]);
    expect(checkTrivyAppenderConfinement([file("scripts/x.ts", "recordTrivyDbEgress();")])).toEqual(
      [],
    );
  });

  test("is exported by the facade and the runner is a rule anchor", () => {
    expect(viaFacade).toBe(checkTrivyAppenderConfinement);
    expect(RULE_ANCHORS).toContain(RUNNER);
  });
});
