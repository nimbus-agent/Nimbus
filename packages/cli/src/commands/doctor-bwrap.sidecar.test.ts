import { describe, expect, test } from "bun:test";
import { type DoctorBwrapHost, findHelper } from "./doctor-bwrap.ts";

/**
 * `findHelper` mirrors the gateway's `resolveHelperPath`, which searches `NIMBUS_SIDECAR_DIR`
 * (`platform/sidecar-dirs.ts`) after the override and before the program's own directory. A
 * doctor that skipped it would report "missing" for a helper the gateway uses.
 */

const SIDECAR_DIR = "/usr/lib/Nimbus";
const IN_SIDECAR_DIR = "/usr/lib/Nimbus/nimbus-sandbox-helper";
const BESIDE = "/usr/bin/nimbus-sandbox-helper";
const INSTALLED = "/usr/lib/nimbus/bin/nimbus-sandbox-helper";

function host(vars: Record<string, string>, files: readonly string[]): DoctorBwrapHost {
  const present = new Set(files);
  return {
    exists: (p) => present.has(p),
    read: () => "",
    which: () => null,
    env: (name) => vars[name],
    execPath: "/usr/bin/nimbus",
  };
}

describe("findHelper and NIMBUS_SIDECAR_DIR, in the gateway's order", () => {
  test("the sidecar directory wins over beside the program and the package's directory", () => {
    const h = host({ NIMBUS_SIDECAR_DIR: SIDECAR_DIR }, [IN_SIDECAR_DIR, BESIDE, INSTALLED]);
    expect(findHelper(h)).toEqual({ kind: "found", path: IN_SIDECAR_DIR });
  });

  test("a helper found only in the sidecar directory is found", () => {
    const h = host({ NIMBUS_SIDECAR_DIR: SIDECAR_DIR }, [IN_SIDECAR_DIR]);
    expect(findHelper(h)).toEqual({ kind: "found", path: IN_SIDECAR_DIR });
  });

  test("the override still wins over the sidecar directory", () => {
    const h = host({ NIMBUS_SANDBOX_HELPER_PATH: "/opt/h", NIMBUS_SIDECAR_DIR: SIDECAR_DIR }, [
      "/opt/h",
      IN_SIDECAR_DIR,
    ]);
    expect(findHelper(h)).toEqual({ kind: "found", path: "/opt/h" });
  });

  test("an empty or relative sidecar directory is ignored, as the gateway ignores it", () => {
    for (const dir of ["", "relative/dir"]) {
      const h = host({ NIMBUS_SIDECAR_DIR: dir }, [`${dir}/nimbus-sandbox-helper`, BESIDE]);
      expect(findHelper(h)).toEqual({ kind: "found", path: BESIDE });
    }
  });

  test("a sidecar directory without the helper falls through to beside the program", () => {
    const h = host({ NIMBUS_SIDECAR_DIR: SIDECAR_DIR }, [BESIDE]);
    expect(findHelper(h)).toEqual({ kind: "found", path: BESIDE });
  });
});
