import { describe, expect, it } from "bun:test";
import { HELPER_NOT_FOUND_REASON, resolveHelperPath } from "./linux-helper-path.ts";
import { sandboxWrapperOnlyEnv } from "./sandbox-policy.ts";

describe("resolveHelperPath with NIMBUS_SIDECAR_DIR", () => {
  const SIDE = "/usr/lib/nimbus-side/nimbus-sandbox-helper";
  const env = { NIMBUS_SIDECAR_DIR: "/usr/lib/nimbus-side" };
  const only =
    (...present: string[]) =>
    (p: string): boolean =>
      present.includes(p);

  it("returns the helper from NIMBUS_SIDECAR_DIR", () => {
    expect(resolveHelperPath("/opt/nimbus/gw", env, only(SIDE))).toBe(SIDE);
  });

  it("a set-but-missing override stays null even when the sidecar dir has one", () => {
    const e = { ...env, NIMBUS_SANDBOX_HELPER_PATH: "/nope" };
    expect(resolveHelperPath("/opt/nimbus/gw", e, only(SIDE))).toBeNull();
  });

  it("the Linux wrapper, seeing only what the gateway forwards, finds the same helper (I15)", () => {
    // The wrapper resolves its helper from its own env (`linux.ts`), which the I1 allowlist builds
    // without NIMBUS_SIDECAR_DIR; only `sandboxWrapperOnlyEnv` carries it across.
    const gatewayEnv = { ...env, PATH: "/usr/bin", GITHUB_PAT: "x" };
    const wrapperEnv = sandboxWrapperOnlyEnv(gatewayEnv, "linux");
    const gw = resolveHelperPath("/opt/nimbus/gw", gatewayEnv, only(SIDE));
    expect(gw).toBe(SIDE);
    expect(resolveHelperPath("/opt/nimbus/gw", wrapperEnv, only(SIDE))).toBe(gw);
  });

  it("the not-found reason names every place resolveHelperPath looks", () => {
    for (const where of [
      "NIMBUS_SANDBOX_HELPER_PATH",
      "NIMBUS_SIDECAR_DIR",
      "/usr/lib/nimbus/bin",
    ]) {
      expect(HELPER_NOT_FOUND_REASON).toContain(where);
    }
  });
});
