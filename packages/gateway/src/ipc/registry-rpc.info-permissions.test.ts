import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchRegistryRpc } from "./registry-rpc.ts";
import {
  FINGERPRINT,
  fetchBag,
  makeRegistry,
  setupRegistryRpcTests,
} from "./testing/registry-rpc.test-helpers.ts";

const scene = setupRegistryRpcTests();
const { call, pin } = scene;

describe("registry.search and registry.info", () => {
  let other: string;
  beforeEach(() => {
    other = mkdtempSync(join(tmpdir(), "nimbus-registry-rpc-b-"));
  });
  afterEach(() => rmSync(other, { recursive: true, force: true }));

  test("info shows permissions from the hash-checked manifest", async () => {
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [
          { version: "1.0.0", channel: "stable", name: "Tool" },
          { version: "1.1.0", channel: "beta", name: "Tool" },
        ],
      },
    });
    pin("main", scene.tmp);
    const out = (await call("registry.info", { id: "acme.tool", registry: "main" })) as {
      value: Record<string, unknown>;
    };
    expect(out.value).toEqual({
      registry: "main",
      id: "acme.tool",
      publisherId: "acme",
      publisherFingerprint: FINGERPRINT,
      verifiedPublisher: null,
      reportUrl: null,
      provenance: null,
      funding: null,
      license: null,
      evidence: {
        baseline: { state: "none", why: "unchecked", text: "no baseline check published" },
        tested: {
          state: "not-evaluated",
          why: "unscored",
          text: "not evaluated",
        },
        history: {
          state: "known",
          firstPublished: "2026-10-01T00:00:00.000Z",
          versions: 2,
          recordedBy: "main",
          text: expect.stringContaining("first published 2026-10-01"),
        },
        checked: { state: "none", why: "unpublished", text: "no checks published" },
      },
      evidenceFor: { version: "1.1.0", channel: "beta" },
      versions: [
        {
          version: "1.1.0",
          channel: "beta",
          publishedAt: "2026-10-01T00:00:00Z",
          packageSizeBytes: 1234,
          blocked: false,
          quality: null,
          permissions: { network: ["api.example.com"], filesystem: { read: [], write: [] } },
          access: {
            networkReach: "not known here (the sandbox is not available to ask)",
            reachKind: "unknown",
            fileAccess: "reads none · writes none (not checked here)",
            canRunHere: null,
            checked: false,
          },
        },
        {
          version: "1.0.0",
          channel: "stable",
          publishedAt: "2026-10-01T00:00:00Z",
          packageSizeBytes: 1234,
          blocked: false,
          quality: null,
        },
      ],
    });
  });

  test("registry.info predicts files with no install path and states the live reach", async () => {
    const readDir = join(scene.tmp, "readable");
    mkdirSync(readDir, { recursive: true });
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [
          {
            version: "1.0.0",
            channel: "stable",
            name: "Tool",
            filesystem: { read: [readDir], write: [] },
          },
        ],
      },
    });
    pin("main", scene.tmp);
    const out = await dispatchRegistryRpc({
      method: "registry.info",
      params: { id: "acme.tool", registry: "main" },
      db: scene.db,
      fetch: fetchBag(),
      evidence: {
        homeDir: scene.tmp,
        sandbox: {
          platform: "linux",
          isFullyActive: () => true,
          degradedReason: () => null,
          canConfine: () => null,
        },
        grantEnv: {
          platform: process.platform,
          protectedRoots: [],
          runtimeReadPaths: [],
          realpath: (p: string) => p,
        },
      },
    });
    const access = (out as { value: { versions: Array<{ access: Record<string, unknown> }> } })
      .value.versions[0]?.access;
    expect(access?.["networkReach"]).toBe("network access to api.example.com");
    expect(String(access?.["fileAccess"])).toContain(readDir);
    expect(access?.["checked"]).toBe(true);
    // No install path: the own-files check did not run, and nothing claims it did.
    expect(String(access?.["fileAccess"])).not.toMatch(/can run|own files/i);
  });

  test("registry.info never resolves a Windows network path a manifest declares", async () => {
    const unc = "\\\\192.0.2.1\\share\\x";
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [
          {
            version: "1.0.0",
            channel: "stable",
            name: "Tool",
            filesystem: { read: [unc], write: [] },
          },
        ],
      },
    });
    pin("main", scene.tmp);
    const resolved: string[] = [];
    const out = await dispatchRegistryRpc({
      method: "registry.info",
      params: { id: "acme.tool", registry: "main" },
      db: scene.db,
      fetch: fetchBag(),
      evidence: {
        homeDir: scene.tmp,
        sandbox: {
          platform: "win32",
          isFullyActive: () => true,
          degradedReason: () => null,
          canConfine: () => null,
        },
        grantEnv: {
          platform: "win32",
          protectedRoots: [],
          runtimeReadPaths: [],
          realpath: (p: string) => {
            resolved.push(p);
            return p;
          },
        },
      },
    });
    const access = (out as { value: { versions: Array<{ access: Record<string, unknown> }> } })
      .value.versions[0]?.access;
    expect(resolved).not.toContain(unc);
    expect(String(access?.["fileAccess"])).toContain(
      `${unc} (network or device path, not checked here)`,
    );
    expect(access?.["canRunHere"]).toBeNull();
    expect(access?.["checked"]).toBe(false);
  });

  test("only the newest version carries access, as permissions does", async () => {
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [
          { version: "1.0.0", channel: "stable", name: "Tool" },
          { version: "1.1.0", channel: "stable", name: "Tool" },
        ],
      },
    });
    pin("main", scene.tmp);
    const out = (await call("registry.info", { id: "acme.tool", registry: "main" })) as {
      value: { versions: Array<{ version: string; access?: unknown }> };
    };
    expect(out.value.versions[0]?.access).toBeDefined();
    expect(out.value.versions[1]?.access).toBeUndefined();
  });

  test("info refuses a manifest whose hash differs from the index", async () => {
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [
          {
            version: "1.0.0",
            channel: "stable",
            name: "Tool",
            manifestOverride: JSON.stringify({
              id: "acme.tool",
              version: "1.0.0",
              entry: "x.js",
              permissions: { network: ["evil.example.com"] },
            }),
          },
        ],
      },
    });
    pin("main", scene.tmp);
    await expect(call("registry.info", { id: "acme.tool", registry: "main" })).rejects.toThrow(
      "ERR_REGISTRY_HASH_MISMATCH",
    );
    // `reportOnly` reads the signed index alone, so the extension can still be reported.
    const report = (await call("registry.info", {
      id: "acme.tool",
      registry: "main",
      reportOnly: true,
    })) as { value: Record<string, unknown> };
    expect(report.value).toEqual({ registry: "main", id: "acme.tool", reportUrl: null });
  });
});
