import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxCwdFor } from "../../../platform/sandbox/sandbox-cwd.ts";
import type { ServerSpec } from "../slot.ts";

export function readSandboxPolicy(spec: ServerSpec): {
  permissions: { network: string[]; filesystem: { read: string[]; write: string[] } };
} {
  const raw = spec.env?.["NIMBUS_SANDBOX_POLICY_JSON"];
  expect(typeof raw).toBe("string");
  return JSON.parse(raw ?? "{}") as {
    permissions: { network: string[]; filesystem: { read: string[]; write: string[] } };
  };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupPhase3ConfigTests() {
  let SANDBOX_CWD: string;

  beforeAll(() => {
    SANDBOX_CWD = mkdtempSync(join(tmpdir(), "nimbus-phase3-config-test-"));
  });

  afterAll(() => {
    if (SANDBOX_CWD) rmSync(SANDBOX_CWD, { recursive: true, force: true });
  });

  function expectSandboxed(spec: ServerSpec, expectedHost?: string): void {
    expect(spec.command).toBe(process.execPath);
    expect(spec.env?.["NIMBUS_SANDBOX_POLICY_JSON"]).toBeDefined();
    const policyId = (
      JSON.parse(spec.env?.["NIMBUS_SANDBOX_POLICY_JSON"] ?? "{}") as { id: string }
    ).id;
    expect(spec.env?.["NIMBUS_SANDBOX_CWD"]).toBe(sandboxCwdFor(SANDBOX_CWD, policyId));
    if (expectedHost !== undefined) {
      const manifest = readSandboxPolicy(spec);
      expect(manifest.permissions.network).toContain(expectedHost);
    }
  }

  return {
    get SANDBOX_CWD() {
      return SANDBOX_CWD;
    },
    expectSandboxed,
  };
}
