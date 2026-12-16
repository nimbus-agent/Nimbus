import { describe, expect, test } from "bun:test";
import {
  TRIVY_DOWNLOAD_HOSTS,
  TRIVY_POLICY_PREFIX,
  trivyBinaryReads,
  trivyDownloadPolicy,
  trivyDownloadPolicyForPreflight,
  trivyScanPolicy,
  trivyScanPolicyForPreflight,
} from "./trivy-policy.ts";

const WIN_BIN = "C:/Program Files/Trivy/trivy.exe";

describe("trivy sandbox policies", () => {
  test("the download policy: exactly the four hosts, reads the binary only, writes nothing", () => {
    const p = trivyDownloadPolicy({ runId: "r1", binary: "/opt/trivy", platform: "linux" });
    expect(p.id).toBe(`${TRIVY_POLICY_PREFIX}r1`);
    expect(p.permissions.network).toEqual([
      "mirror.gcr.io",
      "ghcr.io",
      "pkg-containers.githubusercontent.com",
      "googlecode.l.googleusercontent.com",
    ]);
    expect(p.permissions.filesystem).toEqual({ read: ["/opt/trivy"], write: [] });
    expect(TRIVY_DOWNLOAD_HOSTS).toHaveLength(4);
  });

  test("the scan policy: no network, binary + cache (+ repo), writes nothing", () => {
    const p = trivyScanPolicy({
      runId: "r2",
      binary: "/opt/trivy",
      cacheDir: "/c",
      repo: "/r",
      platform: "linux",
    });
    expect(p.id).toBe("com.nimbus.trivy.r2");
    expect(p.permissions.network).toEqual([]);
    expect(p.permissions.filesystem).toEqual({ read: ["/opt/trivy", "/c", "/r"], write: [] });
    const noRepo = trivyScanPolicy({
      runId: "r3",
      binary: "/opt/trivy",
      cacheDir: "/c",
      platform: "linux",
    });
    expect(noRepo.permissions.filesystem.read).toEqual(["/opt/trivy", "/c"]);
  });

  test("macOS grants the binary file like Linux", () => {
    expect(trivyBinaryReads("/opt/homebrew/bin/trivy", "darwin")).toEqual([
      "/opt/homebrew/bin/trivy",
    ]);
    const p = trivyDownloadPolicy({
      runId: "m",
      binary: "/opt/homebrew/bin/trivy",
      platform: "darwin",
    });
    expect(p.permissions.filesystem.read).toEqual(["/opt/homebrew/bin/trivy"]);
  });

  test("Windows grants no read on the binary (a grant under Program Files fails in the helper), as iac's installReads", () => {
    expect(trivyBinaryReads(WIN_BIN, "win32")).toEqual([]);
    const d = trivyDownloadPolicy({ runId: "w1", binary: WIN_BIN, platform: "win32" });
    expect(d.permissions.filesystem).toEqual({ read: [], write: [] });
    expect(d.permissions.network).toHaveLength(4);
    const s = trivyScanPolicy({
      runId: "w2",
      binary: WIN_BIN,
      cacheDir: "C:/cache",
      repo: "C:/repo",
      platform: "win32",
    });
    expect(s.permissions.filesystem).toEqual({ read: ["C:/cache", "C:/repo"], write: [] });
  });

  test("the preflight shapes use the preflight run id and the same platform rule", () => {
    expect(trivyScanPolicyForPreflight("/b", "/c", "linux").id).toBe("com.nimbus.trivy.preflight");
    expect(trivyScanPolicyForPreflight("/b", "/c", "linux").permissions.network).toEqual([]);
    expect(trivyScanPolicyForPreflight("/b", "/c", "linux").permissions.filesystem.read).toEqual([
      "/b",
      "/c",
    ]);
    expect(
      trivyScanPolicyForPreflight(WIN_BIN, "C:/c", "win32").permissions.filesystem.read,
    ).toEqual(["C:/c"]);
    expect(trivyDownloadPolicyForPreflight("/b", "linux").permissions.network).toHaveLength(4);
    expect(trivyDownloadPolicyForPreflight(WIN_BIN, "win32").permissions.filesystem.read).toEqual(
      [],
    );
  });
});
