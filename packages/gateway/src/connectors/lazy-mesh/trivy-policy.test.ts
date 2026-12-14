import { describe, expect, test } from "bun:test";
import {
  TRIVY_DOWNLOAD_HOSTS,
  TRIVY_POLICY_PREFIX,
  trivyDownloadPolicy,
  trivyDownloadPolicyForPreflight,
  trivyScanPolicy,
  trivyScanPolicyForPreflight,
} from "./trivy-policy.ts";

describe("trivy sandbox policies", () => {
  test("the download policy: exactly the four hosts, reads the binary only, writes nothing", () => {
    const p = trivyDownloadPolicy({ runId: "r1", binary: "/opt/trivy" });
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
    const p = trivyScanPolicy({ runId: "r2", binary: "/opt/trivy", cacheDir: "/c", repo: "/r" });
    expect(p.id).toBe("com.nimbus.trivy.r2");
    expect(p.permissions.network).toEqual([]);
    expect(p.permissions.filesystem).toEqual({ read: ["/opt/trivy", "/c", "/r"], write: [] });
    const noRepo = trivyScanPolicy({ runId: "r3", binary: "/opt/trivy", cacheDir: "/c" });
    expect(noRepo.permissions.filesystem.read).toEqual(["/opt/trivy", "/c"]);
  });

  test("the preflight shapes use the preflight run id", () => {
    expect(trivyScanPolicyForPreflight("/b", "/c").id).toBe("com.nimbus.trivy.preflight");
    expect(trivyScanPolicyForPreflight("/b", "/c").permissions.network).toEqual([]);
    expect(trivyDownloadPolicyForPreflight("/b").permissions.network).toHaveLength(4);
  });
});
