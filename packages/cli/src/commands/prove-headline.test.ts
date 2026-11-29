import { describe, expect, test } from "bun:test";
import "../../test/helpers/cli-mocks.ts";

// Imported AFTER cli-mocks installs the module mocks, mirroring prove.test.ts.
const { formatProveResult } = await import("./prove.ts");

describe("the prove headline names its own narrowness (F9)", () => {
  // Four real outbound attempts to `api.anthropic.com` were made during the audit — the remote
  // intent classifier, a class this ledger does not cover — and `nimbus prove` reported 0. The
  // scope label was honest and the count was correct; the HEADLINE still read as "nothing left
  // the machine", which is the shape `egress-claim-must-match-real-outbound` exists to pre-empt.
  test("the qualifier sits BEFORE the number, in the same clause", () => {
    const line = formatProveResult({
      delta: 0,
      chainOk: true,
      label: "during this query",
      completeness: {
        outboundEgressEvents: 0,
        indeterminate: false,
        coverage: { task: "per-action", sync: "per-run", model: "none" },
      },
    });
    const head = line.split("\n")[0] ?? "";
    expect(head).toContain("in the covered classes");
    // Before the number, not appended after it — a trailing qualifier is the parenthetical that
    // already existed and that readers already skip.
    expect(head.indexOf("in the covered classes")).toBeLessThan(head.indexOf(": 0"));
  });

  test("a non-zero count carries the same qualifier", () => {
    const line = formatProveResult({
      delta: 7,
      chainOk: true,
      label: "in this window",
      completeness: {
        outboundEgressEvents: 7,
        indeterminate: false,
        coverage: { task: "per-action" },
      },
    });
    expect(line).toContain("in the covered classes: 7");
  });

  test("the uncovered classes are still named on their own line", () => {
    const line = formatProveResult({
      delta: 0,
      chainOk: true,
      label: "during this query",
      completeness: {
        outboundEgressEvents: 0,
        indeterminate: false,
        coverage: { task: "per-action", model: "none" },
      },
    });
    expect(line).toContain("not observed: model");
  });
});
