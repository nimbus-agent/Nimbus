import { describe, expect, it } from "bun:test";
import { resolveHelperPath } from "./linux-forwarder.ts";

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
});
