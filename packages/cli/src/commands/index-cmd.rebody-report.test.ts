import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { printRebodySummaryText } from "./index-cmd/rebody-report.ts";

let out: ReturnType<typeof captureOutput>;

beforeEach(() => {
  out = captureOutput();
});

afterEach(() => {
  out.restore();
});

const RUN = { jobId: "j", durationMs: 5, dryRun: false } as const;

/** The lines before the caveat that every report ends its pending section with. */
function pendingLines(): string[] {
  return out.stdout.split("\nnote: rebody works by")[0]?.split("\n") ?? [];
}

describe("rebody report: pending depth before and after", () => {
  test("lists both kinds, keys from either side sorted, a missing side as 0", () => {
    printRebodySummaryText({
      ...RUN,
      pendingBefore: { notion: 3, jira: 1 },
      pendingAfter: { slack: 2, jira: 0 },
      pendingMetaBefore: { linear: 4 },
      pendingMetaAfter: { asana: 1 },
    });
    expect(pendingLines()).toEqual([
      "pending bodies (before -> after):",
      "  jira: 1 -> 0",
      "  notion: 3 -> 0",
      "  slack: 0 -> 2",
      "pending metadata (before -> after):",
      "  asana: 0 -> 1",
      "  linear: 4 -> 0",
    ]);
  });

  test("says there are no pending bodies, and stays silent about metadata", () => {
    printRebodySummaryText({ ...RUN });
    expect(pendingLines()).toEqual(["pending bodies: none."]);
  });
});

describe("rebody report: cannotImprove service:type prefix lookup", () => {
  test("qualifies a service:type entry when its service prefix has pending metadata", () => {
    printRebodySummaryText({
      jobId: "j",
      durationMs: 5,
      dryRun: true,
      pending: { figma: 2, outlook: 3 },
      pendingMeta: { outlook: 1 },
      cannotImprove: ["figma", "outlook:event"],
    });
    expect(out.stdout).toMatch(/^cannot improve: figma — /m);
    expect(out.stdout).not.toMatch(/^cannot improve:.*outlook:event/m);
    expect(out.stdout).toMatch(
      /^outlook:event — .*do not yet index full bodies.*pending metadata to recover/m,
    );
  });
});
