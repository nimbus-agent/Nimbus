import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { REPO_ROOT } from "../structure-audit/lib.ts";

/**
 * The Linux sandbox helper is built once, in `build-gateway`, and travels inside the
 * `nimbus-gateway-linux-x64` artifact. `publish-release` (and the desktop release workflow) consume
 * it from there instead of running `make` themselves.
 */

const MAKE = "make -C packages/gateway/src-native/sandbox-helper";
const HELPER = "dist/nimbus-sandbox-helper";

interface Step {
  readonly name?: string;
  readonly if?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly with?: { readonly path?: string };
}
interface Job {
  readonly steps?: readonly Step[];
}

const workflow = loadYaml(
  readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8"),
) as {
  readonly jobs: Record<string, Job>;
};

function steps(job: string): readonly Step[] {
  const found = workflow.jobs[job]?.steps;
  if (found === undefined) throw new Error(`release.yml: job ${job} has no steps`);
  return found;
}

describe("release.yml sandbox helper", () => {
  test("build-gateway builds it on the Linux leg only, and checks it is static", () => {
    const step = steps("build-gateway").find((s) => s.run?.includes(MAKE) === true);
    expect(step).toBeDefined();
    expect(step?.if).toContain("matrix.target.os == 'linux'");
    expect(step?.run).toContain("grep -q 'statically linked' <<< \"$helper_kind\"");
    expect(step?.run).toContain(HELPER);
  });

  test("build-gateway uploads it in the gateway artifact", () => {
    const upload = steps("build-gateway").find(
      (s) => s.uses?.startsWith("actions/upload-artifact@") === true,
    );
    expect(upload?.with?.path).toContain(HELPER);
  });

  test("publish-release does not build it again", () => {
    for (const s of steps("publish-release")) expect(s.run ?? "").not.toContain(MAKE);
  });

  test("publish-release copies it from the artifact and restores the executable bit", () => {
    const linux = steps("publish-release").find(
      (s) => s.name?.startsWith("Linux installers") === true,
    );
    expect(linux?.run).toContain("dist/nimbus-gateway-linux-x64/nimbus-sandbox-helper");
    const chmods = (linux?.run ?? "").split("\n").filter((l) => l.includes("chmod +x"));
    expect(chmods.some((l) => l.includes("dist/headless-bundle/nimbus-sandbox-helper"))).toBe(true);
  });
});
