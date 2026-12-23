// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the expected text is a GitHub Actions `${{ }}` expression, not a JS template.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

interface Step {
  readonly id?: string;
  readonly if?: string;
  readonly run?: string;
  readonly env?: Record<string, string>;
  readonly "continue-on-error"?: boolean;
}
interface Job {
  readonly if?: string;
  readonly uses?: string;
  readonly needs?: string | readonly string[];
  readonly permissions?: Record<string, string>;
  readonly steps?: readonly Step[];
}
interface Workflow {
  readonly permissions?: unknown;
  readonly jobs: Record<string, Job>;
}

function workflow(name: string): Workflow {
  const path = join(import.meta.dir, "..", "..", ".github", "workflows", name);
  return loadYaml(readFileSync(path, "utf8")) as Workflow;
}
const judge = (job: Job | undefined): Step | undefined =>
  job?.steps?.find((s) => s.id === "release-only");

describe("_release-only.yml", () => {
  const ci = judge(workflow("ci.yml").jobs["filter"]);
  const detect = workflow("_release-only.yml").jobs["detect"];

  test("asks ci.yml's question, of the same PRs, with the same judge", () => {
    expect(ci?.run).toContain("release-only-diff.ts");
    expect(detect?.if).toBe(ci?.if ?? "missing");
    expect(judge(detect)?.run).toBe(ci?.run ?? "missing");
    expect(judge(detect)?.env).toEqual(ci?.env ?? {});
    expect(judge(detect)?.["continue-on-error"]).toBe(true);
  });

  for (const os of ["macos", "windows", "linux"]) {
    test(`the ${os} upgrade smoke skips on a clear yes and runs on anything else`, () => {
      const { jobs } = workflow(`desktop-${os}-upgrade-smoke.yml`);
      expect(jobs["release-only"]).toEqual({
        // The workflow grants nothing, and a called workflow cannot take more than its caller has.
        permissions: { contents: "read" },
        uses: "./.github/workflows/_release-only.yml",
      });
      expect(jobs["upgrade-smoke"]?.needs).toBe("release-only");
      const runsUnlessYes =
        "${{ !cancelled() && needs.release-only.outputs.release-only != 'true' }}";
      expect(jobs["upgrade-smoke"]?.if).toBe(runsUnlessYes);
    });
  }
});
