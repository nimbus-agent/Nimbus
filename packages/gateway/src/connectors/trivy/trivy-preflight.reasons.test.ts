// The preflight reason set boot matches a Trivy pause against (final review I3), and the per-OS
// binary read grant readiness asks the sandbox about (I2).
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { defaultTrivyConfig } from "../../config/trivy-toml.ts";
import type { SandboxPolicy } from "../../platform/sandbox/sandbox-policy.ts";
import {
  isTrivyPreflightReason,
  TRIVY_DISABLED_REASON,
  TRIVY_PREFLIGHT_REASONS,
  trivyDatabaseMissingReason,
  trivyDatabaseRefusedReason,
  trivyDownloadUnconfinableReason,
  trivyNotInstalledReason,
  trivyPreflight,
  trivyScanUnconfinableReason,
} from "./trivy-preflight.ts";

describe("isTrivyPreflightReason", () => {
  const cache = join("C:", "Users", "a (x)", "trivy-cache[1]");
  const built = [
    TRIVY_DISABLED_REASON,
    trivyNotInstalledReason(undefined),
    trivyNotInstalledReason("/opt/bin/trivy+?.exe"),
    trivyScanUnconfinableReason("bwrap is missing"),
    trivyDownloadUnconfinableReason("no host filter (macOS ports only)"),
    trivyDatabaseMissingReason(cache),
    trivyDatabaseRefusedReason(cache, "is a link"),
  ];

  test("every reason the preflight builds matches, one matcher per builder", () => {
    for (const r of built) expect(isTrivyPreflightReason(r)).toBe(true);
    expect(TRIVY_PREFLIGHT_REASONS).toHaveLength(built.length);
  });

  test("anything else does not: no reason, an owner's pause, other text around a reason", () => {
    expect(isTrivyPreflightReason(null)).toBe(false);
    expect(isTrivyPreflightReason(undefined)).toBe(false);
    expect(isTrivyPreflightReason("")).toBe(false);
    expect(isTrivyPreflightReason("connector paused")).toBe(false);
    expect(isTrivyPreflightReason("preflight failed: boom")).toBe(false);
    expect(isTrivyPreflightReason(`x${TRIVY_DISABLED_REASON}`)).toBe(false);
    expect(isTrivyPreflightReason(`${TRIVY_DISABLED_REASON} `)).toBe(false);
    expect(isTrivyPreflightReason("the sandbox cannot confine Trivy on this machine: ")).toBe(
      false,
    );
    expect(isTrivyPreflightReason(trivyNotInstalledReason("x").replace("Trivy", "Snyk"))).toBe(
      false,
    );
  });
});

describe("trivyPreflight asks about the per-OS binary grant", () => {
  function seen(platform: NodeJS.Platform): SandboxPolicy[] {
    const policies: SandboxPolicy[] = [];
    trivyPreflight({
      config: () => ({ ...defaultTrivyConfig(), enabled: true }),
      cacheDir: "/cache",
      sandbox: {
        canConfine: (p) => {
          policies.push(p);
          return null;
        },
      },
      resolveBinary: () => "/opt/trivy",
      platform,
    });
    return policies;
  }

  test("Linux and macOS: the binary is read-granted in both shapes", () => {
    for (const os of ["linux", "darwin"] as const) {
      const [scan, download] = seen(os);
      expect(scan?.permissions.filesystem.read).toEqual(["/opt/trivy", "/cache"]);
      expect(download?.permissions.filesystem.read).toEqual(["/opt/trivy"]);
    }
  });

  test("Windows: no grant on the binary (a Program Files grant fails in the helper)", () => {
    const [scan, download] = seen("win32");
    expect(scan?.permissions.filesystem.read).toEqual(["/cache"]);
    expect(download?.permissions.filesystem.read).toEqual([]);
  });
});
