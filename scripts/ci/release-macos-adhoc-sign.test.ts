// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions `${{ }}` expressions and shell `${VAR}` text read from the workflow, not JS templates.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { REPO_ROOT } from "../structure-audit/lib.ts";

/**
 * `bun build --compile` on Intel keeps bun's own Developer ID signature, which is invalid once the
 * payload is embedded, so a later process is refused the binary's own keychain items. An ad hoc
 * re-sign fixes that. It must run right after the compile and BEFORE the Ed25519 sign (the
 * `.sig`/`.sha256` must cover the re-signed bytes) and before every upload.
 */

interface Step {
  readonly name?: string;
  readonly if?: string;
  readonly run?: string;
  readonly "timeout-minutes"?: number;
}
interface Job {
  readonly strategy?: {
    readonly matrix?: { readonly target?: readonly { readonly os?: string }[] };
  };
  readonly "timeout-minutes"?: number;
  readonly steps?: readonly Step[];
}
interface Workflow {
  readonly jobs: Record<string, Job>;
}

const RESIGN = "Ad hoc re-sign (macOS)";
const release = loadYaml(
  readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8"),
) as Workflow;

const CASES = [
  [
    "build-gateway",
    "Build Gateway binary (non-Windows)",
    "dev.nimbus.gateway",
    "Sign binary (Ed25519 updater)",
  ],
  ["build-cli", "Build CLI binary (non-Windows)", "dev.nimbus.cli", "Upload artifact"],
] as const;

function stepsOf(jobId: string): readonly Step[] {
  const j = release.jobs[jobId];
  if (j === undefined) throw new Error(`job ${jobId} is missing`);
  return j.steps ?? [];
}
function indexOf(steps: readonly Step[], name: string): number {
  return steps.findIndex((s) => s.name === name);
}
function resign(jobId: string): Step {
  const s = stepsOf(jobId).find((x) => x.name === RESIGN);
  if (s === undefined) throw new Error(`${jobId} has no "${RESIGN}" step`);
  return s;
}

for (const [jobId, build, identifier, before] of CASES) {
  describe(jobId, () => {
    test(`the ad hoc re-sign follows the compile and precedes ${before}`, () => {
      const steps = stepsOf(jobId);
      const at = indexOf(steps, RESIGN);
      expect(at).toBeGreaterThan(0);
      expect(at).toBe(indexOf(steps, build) + 1);
      expect(at).toBeLessThan(indexOf(steps, before));
      expect(at).toBeLessThan(indexOf(steps, "Upload artifact"));
    });

    test("the step runs on both macOS targets only", () => {
      const cond = resign(jobId).if;
      expect(cond).toBe("startsWith(matrix.target.os, 'macos')");
      // Evaluate the `if:` prefix test against the job's real matrix os values.
      const osValues = (release.jobs[jobId]?.strategy?.matrix?.target ?? []).map((t) => t.os);
      expect(osValues.length).toBeGreaterThan(0);
      const matched = osValues.filter((os) => os?.startsWith("macos"));
      expect(matched.length).toBe(2);
      expect(osValues.filter((os) => !os?.startsWith("macos")).sort()).toEqual([
        "linux",
        "windows",
      ]);
    });

    test("the job has exactly one ad hoc re-sign step", () => {
      expect(stepsOf(jobId).filter((s) => s.name === RESIGN).length).toBe(1);
    });

    test(`it signs ad hoc with the ${identifier} identifier and asserts Signature=adhoc`, () => {
      const run = resign(jobId).run ?? "";
      expect(run).toContain("set -euo pipefail");
      expect(run).toContain(`codesign --force -s - --identifier ${identifier} "$BIN"`);
      expect(run).toContain('codesign --verify --verbose "$BIN"');
      expect(run).toContain('sig_info="$(codesign -dvvv "$BIN" 2>&1)"');
      expect(run).toContain("grep -q '^Signature=adhoc$' <<< \"$sig_info\"");
    });

    test("the signature check pipes nothing into grep (SIGPIPE under pipefail)", () => {
      const run = resign(jobId).run ?? "";
      expect(run).not.toContain("| grep -q");
      for (const line of run.split("\n")) {
        const code = line.replace(/#.*$/, "");
        expect(code).not.toMatch(/codesign[^\n]*\|/);
        expect(code).not.toMatch(/\|\s*grep/);
      }
    });

    test("the step and the job keep a timeout", () => {
      expect(resign(jobId)["timeout-minutes"]).toBeGreaterThan(0);
      expect(release.jobs[jobId]?.["timeout-minutes"]).toBeGreaterThan(0);
    });
  });
}
