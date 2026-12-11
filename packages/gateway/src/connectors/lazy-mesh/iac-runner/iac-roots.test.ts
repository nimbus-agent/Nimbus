/**
 * IPC secrets S5: the private socket folder `<tmpdir>/nimbus-<euid>` (macOS `/tmp/nimbus-<euid>`)
 * holds the gateway's socket when no runtime folder is set, so no approved Terraform directory may
 * overlap it. (The rest of the list is pinned in `lazy-mesh/iac-runner.test.ts`.)
 */
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { posix } from "node:path";

import { effectiveUid } from "../../../platform/socket-dir.ts";
import { iacProtectedRootsFor } from "./iac-roots.ts";

const p = {
  dataDir: "/d/data",
  configDir: "/d/config",
  sandboxDir: "/d/cache/nimbus/sandbox",
  extensionsDir: "/d/ext",
  tempDir: "/tmp/nimbus",
};

describe("the private socket folder is a protected root (S5)", () => {
  test("on Linux, with or without a runtime folder", () => {
    const folder = posix.join(tmpdir(), `nimbus-${effectiveUid()}`);
    expect(iacProtectedRootsFor(p, "linux", undefined)).toContain(folder);
    expect(iacProtectedRootsFor(p, "linux", "/run/user/1")).toContain(folder);
  });

  test("on macOS", () => {
    expect(iacProtectedRootsFor(p, "darwin", undefined)).toContain(`/tmp/nimbus-${effectiveUid()}`);
  });

  test("not on Windows (a named pipe has no folder)", () => {
    expect(iacProtectedRootsFor(p, "win32", undefined).some((r) => r.includes("nimbus-"))).toBe(
      false,
    );
  });
});
