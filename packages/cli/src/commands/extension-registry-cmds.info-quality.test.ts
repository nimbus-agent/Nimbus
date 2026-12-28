import { describe, expect, test } from "bun:test";
import { runExtensionInfoRemote } from "./extension-registry-cmds.ts";
import { harness } from "./testing/extension-registry-cmds.test-helpers.ts";

describe("nimbus extension info --remote — quality", () => {
  const info =
    (versions: unknown[], registry = "main") =>
    () => ({
      registry,
      id: "acme.tool",
      publisherId: "acme",
      publisherFingerprint: "d".repeat(32),
      versions,
    });
  const version = (v: string, extra: Record<string, unknown>) => ({
    version: v,
    channel: "stable",
    publishedAt: "2026-10-01T00:00:00Z",
    packageSizeBytes: 10,
    ...extra,
  });

  test("each version names its registry-measured score, or says it was not evaluated", async () => {
    const h = harness(
      info([
        version("3.0.0", { quality: { score: 87, cases: 8, passed: 7 } }),
        version("2.0.0", { quality: null }),
        version("1.0.0", {}),
      ]),
    );
    expect(await runExtensionInfoRemote("acme.tool", "main", false, h.deps)).toBe(0);
    expect(h.stdout()).toContain(
      "  3.0.0  stable  2026-10-01T00:00:00Z  10 bytes\n    quality 87/100 (measured by main)\n",
    );
    expect(h.stdout()).toContain(
      "  2.0.0  stable  2026-10-01T00:00:00Z  10 bytes\n    not evaluated\n",
    );
    expect(h.stdout()).toContain(
      "  1.0.0  stable  2026-10-01T00:00:00Z  10 bytes\n    not evaluated\n",
    );
  });

  test("a malformed quality is not evaluated: never an error, a stack or a score", async () => {
    const h = harness(
      info([
        version("2.0.0", {
          quality: null,
          qualityInvalid: "quality.score does not match passed and cases",
        }),
        version("1.0.0", { quality: { score: "x" } }),
      ]),
    );
    expect(await runExtensionInfoRemote("acme.tool", "main", false, h.deps)).toBe(0);
    expect(h.stdout().match(/ {4}not evaluated\n/g)).toHaveLength(2);
    expect(h.stdout()).not.toContain("quality ");
    expect(h.stderr()).toBe("");
  });

  test("the registry name in the quality line loses its control characters", async () => {
    const esc = String.fromCodePoint(0x1b);
    const h = harness(
      info([version("1.0.0", { quality: { score: 50, cases: 2, passed: 1 } })], `main${esc}[2J`),
    );
    await runExtensionInfoRemote("acme.tool", undefined, false, h.deps);
    expect(h.stdout()).not.toContain(esc);
    expect(h.stdout()).toContain("    quality 50/100 (measured by main[2J)\n");
  });
});

describe("nimbus extension info --remote — edge cases", () => {
  test("an empty id is a usage error and calls nothing", async () => {
    const h = harness(() => ({}));
    expect(await runExtensionInfoRemote(" ", "main", false, h.deps)).toBe(2);
    expect(h.stderr()).toBe(
      "Usage: nimbus extension info <id> --registry <name> | --remote [--json]\n",
    );
    expect(h.calls).toEqual([]);
  });

  test("an error that is not a registry error propagates instead of being printed", async () => {
    const h = harness(() => {
      throw new Error("ECONNRESET: socket closed");
    });
    await expect(runExtensionInfoRemote("acme.tool", undefined, false, h.deps)).rejects.toThrow(
      "ECONNRESET",
    );
    expect(h.stderr()).toBe("");
  });

  test("a non-Error rejection carrying a registry code is still printed and exits 1", async () => {
    const h = harness(() => {
      throw "ERR_REGISTRY_NOT_FOUND: acme.tool";
    });
    expect(await runExtensionInfoRemote("acme.tool", "main", false, h.deps)).toBe(1);
    expect(h.stderr()).toBe("ERR_REGISTRY_NOT_FOUND: acme.tool\n");
  });

  test("--json prints the gateway's answer verbatim", async () => {
    const answer = {
      registry: "main",
      id: "acme.tool",
      publisherId: "acme",
      publisherFingerprint: "a".repeat(32),
      versions: [],
    };
    const h = harness(() => answer);
    expect(await runExtensionInfoRemote("acme.tool", "main", true, h.deps)).toBe(0);
    expect(JSON.parse(h.stdout())).toEqual(answer);
  });

  test("permissions print (none) for an empty grant, and a version without permissions prints none", async () => {
    const h = harness(() => ({
      registry: "main",
      id: "acme.tool",
      publisherId: "acme",
      publisherFingerprint: "b".repeat(32),
      versions: [
        {
          version: "2.0.0",
          channel: "beta",
          publishedAt: "2026-10-02T00:00:00Z",
          packageSizeBytes: 20,
          permissions: {
            network: [],
            filesystem: { read: ["~/notes"], write: ["~/out", "~/tmp"] },
          },
        },
        {
          version: "1.0.0",
          channel: "stable",
          publishedAt: "2026-10-01T00:00:00Z",
          packageSizeBytes: 10,
        },
      ],
    }));
    expect(await runExtensionInfoRemote("acme.tool", "main", false, h.deps)).toBe(0);
    const out = h.stdout();
    expect(out).toContain("  2.0.0  beta  2026-10-02T00:00:00Z  20 bytes\n");
    expect(out).toContain("  network:    (none)\n");
    expect(out).toContain("  fs read:    ~/notes\n");
    expect(out).toContain("  fs write:   ~/out, ~/tmp\n");
    expect(out).toContain("  1.0.0  stable  2026-10-01T00:00:00Z  10 bytes\n");
    // Only the version that carries permissions prints a permissions block.
    expect(out.match(/Permissions \(newest version/g)).toHaveLength(1);
  });

  test("an empty filesystem grant prints (none) for both read and write", async () => {
    const h = harness(() => ({
      registry: "main",
      id: "acme.tool",
      publisherId: "acme",
      publisherFingerprint: "c".repeat(32),
      versions: [
        {
          version: "1.0.0",
          channel: "stable",
          publishedAt: "2026-10-01T00:00:00Z",
          packageSizeBytes: 10,
          permissions: { network: ["a.example", "b.example"], filesystem: { read: [], write: [] } },
        },
      ],
    }));
    expect(await runExtensionInfoRemote("acme.tool", undefined, false, h.deps)).toBe(0);
    expect(h.stdout()).toContain("  network:    a.example, b.example\n");
    expect(h.stdout()).toContain("  fs read:    (none)\n");
    expect(h.stdout()).toContain("  fs write:   (none)\n");
  });
});
