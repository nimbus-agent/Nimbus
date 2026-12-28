/**
 * Real, end-to-end spawns through the `__nimbus-sandbox` role, on every platform Nimbus ships on.
 *
 * Nothing else in the suite does this. `linux-helper-launcher.test.ts` (Linux-only) runs the raw
 * native helper binary directly — it never goes through `sandbox-wrapper.ts`, and it says nothing
 * about Windows or macOS at all. That gap is exactly what let a broken Windows spawn path
 * (Task 5's fix) survive a green three-OS CI matrix: nothing in CI ever spawned through this role
 * for real on any OS but Linux. This file closes that hole.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  SANDBOX_CWD_ENV,
  SANDBOX_POLICY_ENV,
} from "../../../../src/platform/sandbox/sandbox-policy.ts";
import { IS_CI } from "./sandbox-wrapper-spawn.diagnostics.test-helpers.ts";
import {
  ARGV_SEP,
  childProcess,
  createWrapperTree,
  DENIED_CODE,
  GATEWAY_ENTRY,
  IS_WIN,
  JS_WRITE_ARGV,
  MISSING,
  PS_WRITE,
  PS_WRITE_ARGV,
  psQuote,
  READY,
  runThroughWrapper,
  UNEXPECTED_SUCCESS_CODE,
} from "./sandbox-wrapper-spawn.test-helpers.ts";

const { root, work, outside, policy } = createWrapperTree();

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// A missing prerequisite is a local-dev convenience skip (a contributor without `bwrap` should
// not be blocked) but a CI failure: `!READY && !IS_CI` only suppresses the whole suite off-CI.
// On CI with a missing prerequisite, the describe block still runs — see the CI-fail-fast branch
// immediately inside it, which registers one loud, named failure instead of the five real tests.
describe.skipIf(!READY && !IS_CI)("sandbox wrapper: real spawn on every platform", () => {
  if (IS_CI && !READY) {
    // Fix 2 (fix round 1): a skip and a pass are indistinguishable in a CI summary — that
    // indistinguishability is precisely how the original Windows defect survived a green
    // three-OS matrix. So on CI, an unmet precondition must go RED with a named reason instead
    // of silently skipping. This is the only test bun-test-registers on CI when the precondition
    // is unmet; the five real spawn tests below are deliberately not registered in that case —
    // running them anyway would only produce confusing secondary failures on top of this one.
    // `expect.unreachable` rather than a bare `throw`: the two fail this test identically, but an
    // assertion-free body is what S2699 flags — and it is right to, because that shape is
    // indistinguishable from a test that simply forgot to assert. Reaching this line IS the
    // failure, which is exactly what `unreachable` says.
    it("fails loudly instead of silently skipping when its CI prerequisite is missing", () => {
      expect.unreachable(
        `sandbox-wrapper-spawn: CI precondition unmet — ${MISSING}. ` +
          "This suite must never silently skip on CI: that is the exact hole it exists to " +
          "close. Install the missing sandbox dependency for this platform's CI job and re-run.",
      );
    });
    return;
  }

  it("round-trips stdout through the sandbox — the property MCP stdio depends on", () => {
    const { argv } = childProcess(
      work,
      "hello",
      IS_WIN ? PS_WRITE("hello-from-sandbox") : 'process.stdout.write("hello-from-sandbox")',
    );
    const r = runThroughWrapper(policy(), work, argv);
    expect(r.stdout).toContain("hello-from-sandbox");
    expect(r.status).toBe(0);
  });

  it("propagates the child's exit code", () => {
    const { argv } = childProcess(work, "exit7", IS_WIN ? "exit 7" : "process.exit(7)");
    expect(runThroughWrapper(policy(), work, argv).status).toBe(7);
  });

  it("refuses a path the policy does not grant", () => {
    // This is what makes it a SANDBOX test rather than a spawn test: without it the whole suite
    // would pass against an unsandboxed spawn. See `DENIED_CODE`'s own comment for why this
    // asserts an exact distinctive code rather than merely `status !== 0`.
    const secretPath = join(outside, "secret.txt");
    const body = IS_WIN
      ? [
          "try {",
          `  $null = [IO.File]::ReadAllBytes('${psQuote(secretPath)}')`,
          `  exit ${UNEXPECTED_SUCCESS_CODE}`,
          "} catch {",
          `  exit ${DENIED_CODE}`,
          "}",
        ].join("\n")
      : [
          "try {",
          `  require("fs").readFileSync(${JSON.stringify(secretPath)});`,
          `  process.exit(${UNEXPECTED_SUCCESS_CODE});`,
          "} catch (e) {",
          `  process.exit(${DENIED_CODE});`,
          "}",
        ].join("\n");
    const { argv } = childProcess(work, "peek", body);
    const r = runThroughWrapper(policy(), work, argv);
    expect(r.status).toBe(DENIED_CODE);
  });

  it("passes child argv through verbatim, quotes and trailing backslashes included", () => {
    // The Windows helper rebuilds a command line from argv, and naive quoting corrupts both of
    // these. Reachable, not hypothetical: connector.addMcp stores a user-supplied args_json that
    // becomes the child argv. On Linux/macOS this passes trivially — that is the point, it pins
    // the property on every platform rather than only where it is easy to break.
    const passthroughArgs = ['{"k":"v"}', "C:\\dir\\", "a b", "plain"];
    const { argv } = childProcess(work, "argv", IS_WIN ? PS_WRITE_ARGV : JS_WRITE_ARGV);
    const r = runThroughWrapper(policy(), work, [...argv, ...passthroughArgs]);
    expect(r.stdout.split(ARGV_SEP)).toEqual(passthroughArgs);
  });

  it("rejects a spawn with no policy at all", () => {
    const r = spawnSync(process.execPath, [GATEWAY_ENTRY, "__nimbus-sandbox", "cmd"], {
      encoding: "utf8",
      env: { ...process.env, [SANDBOX_CWD_ENV]: work },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(SANDBOX_POLICY_ENV);
  });
});
