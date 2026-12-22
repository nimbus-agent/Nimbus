import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import {
  fetchSandboxPosture,
  hasFlag,
  runExtensionDisable,
  runExtensionEnable,
  runExtensionInfo,
  runExtensionRehash,
  runExtensionRevoke,
  setupExtensionTests,
  stripFlags,
  takeFlagValue,
  withProcessExitCode,
} from "./testing/extension.test-helpers.ts";

const { out } = setupExtensionTests();

beforeEach(() => {
  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    writable: true,
    value: true,
  });
});

describe("hasFlag", () => {
  test("returns true when flag is present", () => {
    expect(hasFlag(["--json", "x"], "--json")).toBe(true);
  });
  test("returns false when absent", () => {
    expect(hasFlag(["x", "y"], "--json")).toBe(false);
  });
});

describe("takeFlagValue", () => {
  test("returns value after flag", () => {
    expect(takeFlagValue(["--filter", "needs-reinstall"], "--filter")).toBe("needs-reinstall");
  });
  test("returns undefined when flag missing", () => {
    expect(takeFlagValue(["other"], "--filter")).toBeUndefined();
  });
  test("returns undefined when flag is final arg", () => {
    expect(takeFlagValue(["--filter"], "--filter")).toBeUndefined();
  });
});

describe("stripFlags", () => {
  test("removes --yes / -y / --json", () => {
    expect(stripFlags(["a", "--yes", "b", "-y", "c", "--json"])).toEqual(["a", "b", "c"]);
    // `approve --model <id>` must not send "--model" as the id.
    expect(stripFlags(["--model", "a.b"])).toEqual(["a.b"]);
    expect(stripFlags(["a.b", "--model"])).toEqual(["a.b"]);
    // `remove --clean-deps <id>` must not send "--clean-deps" as the id.
    expect(stripFlags(["--clean-deps", "pack"])).toEqual(["pack"]);
  });
  test("removes --filter + value pair", () => {
    expect(stripFlags(["info", "--filter", "needs-reinstall", "id"])).toEqual(["info", "id"]);
  });
  test("removes --publisher-key + value pair", () => {
    expect(stripFlags(["install", "/p", "--publisher-key", "/tmp/k"])).toEqual(["install", "/p"]);
  });
  test("stripFlags keeps the id when --registry and --version precede it", () => {
    expect(stripFlags(["info", "--registry", "main", "--version", "1.0.0", "acme.tool"])).toEqual([
      "info",
      "acme.tool",
    ]);
    expect(
      stripFlags(["install", "--channel", "beta", "--to", "2.0.0", "--remote", "a.b"]),
    ).toEqual(["install", "a.b"]);
  });
  test("removes clone's --into and --publisher value pairs", () => {
    expect(stripFlags(["acme/tool", "--into", "/d", "--publisher", "bob"])).toEqual(["acme/tool"]);
  });
  test("preserves non-flag positional args", () => {
    expect(stripFlags(["install", "/some/path"])).toEqual(["install", "/some/path"]);
  });
});

describe("fetchSandboxPosture", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("returns platform_capabilities when present", async () => {
    const { client } = createMockIpcClient([
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    const posture = await fetchSandboxPosture(client);
    expect(posture).toEqual({ network: "per_host", reason: null });
  });

  test("returns null when sandbox key missing", async () => {
    const { client } = createMockIpcClient([{ unrelated: true }]);
    expect(await fetchSandboxPosture(client)).toBeNull();
  });

  test("returns null when diag.snapshot throws", async () => {
    const { client } = createMockIpcClient([new Error("boom")]);
    expect(await fetchSandboxPosture(client)).toBeNull();
  });
});

describe("runExtensionRehash", () => {
  const origIsTty = process.stdout.isTTY;
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: origIsTty });
  });

  test("throws when the id is missing", async () => {
    const { client } = createMockIpcClient([]);
    await expect(runExtensionRehash(client, ["rehash"], [])).rejects.toThrow(/extension rehash/);
  });

  test("refuses without --yes in non-TTY mode, before any call", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    const { client, calls } = createMockIpcClient([]);
    const refusal = await withProcessExitCode(async () => {
      await runExtensionRehash(client, ["rehash", "x"], ["x"]);
      expect(process.exitCode).toBe(2);
    });
    expect(refusal).toContain("nimbus extension rehash needs an interactive terminal");
    expect(calls).toHaveLength(0);
  });

  test("--yes calls extension.rehash, answers the gateway prompt, and reports the adoption", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    const handlers = new Map<string, (params: unknown) => void>();
    const { client, calls } = createMockIpcClient(
      [{ id: "x", treeDigest: "ab".repeat(32), changed: true }],
      handlers,
    );
    await runExtensionRehash(client, ["rehash", "x", "--yes"], ["x"]);
    expect(calls[0]).toEqual({ method: "extension.rehash", params: { id: "x" } });
    expect(handlers.has("consent.request")).toBe(true);
    expect(out.stdout).toContain("adopted tree digest");
  });

  test("an unchanged tree says so", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const { client } = createMockIpcClient([
      { id: "x", treeDigest: "cd".repeat(32), changed: false },
    ]);
    await runExtensionRehash(client, ["rehash", "x"], ["x"]);
    expect(out.stdout).toContain("unchanged");
  });
});

describe("runExtensionEnable", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("throws on missing id", async () => {
    const { client } = createMockIpcClient([]);
    await expect(runExtensionEnable(client, [])).rejects.toThrow(/extension enable/);
  });

  test("happy path prints ok envelope", async () => {
    const { client, calls } = createMockIpcClient([{ ok: true }]);
    await runExtensionEnable(client, ["my.ext"]);
    expect(calls[0]?.method).toBe("extension.enable");
    expect(calls[0]?.params).toEqual({ id: "my.ext" });
    expect(out.stdout).toContain('"ok": true');
  });

  test("propagates IPC errors", async () => {
    const { client } = createMockIpcClient([new Error("unknown extension")]);
    await expect(runExtensionEnable(client, ["bogus"])).rejects.toThrow(/unknown extension/);
  });
});

describe("runExtensionDisable", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("throws on missing id", async () => {
    const { client } = createMockIpcClient([]);
    await expect(runExtensionDisable(client, [])).rejects.toThrow(/extension disable/);
  });

  test("happy path prints ok envelope", async () => {
    const { client, calls } = createMockIpcClient([{ ok: true }]);
    await runExtensionDisable(client, ["my.ext"]);
    expect(calls[0]?.method).toBe("extension.disable");
    expect(calls[0]?.params).toEqual({ id: "my.ext" });
  });

  test("propagates IPC errors", async () => {
    const { client } = createMockIpcClient([new Error("disable failed")]);
    await expect(runExtensionDisable(client, ["x"])).rejects.toThrow(/disable failed/);
  });
});

describe("runExtensionInfo --deps (T2 PR 4)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("--deps appends Dependencies section with forward + reverse deps", async () => {
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext-a",
          version: "1.0.0",
          enabled: 1,
          forwardDeps: [
            { id: "dep-x", range: "^1.0.0" },
            { id: "dep-y", range: ">=2.0.0" },
          ],
          reverseDeps: [{ extensionId: "parent-a", range: "~0.5.0" }],
        },
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext-a"], ["info", "ext-a", "--deps"]);
    expect(out.stdout).toContain("Dependencies:");
    expect(out.stdout).toContain("dep-x");
    expect(out.stdout).toContain("dep-y");
    expect(out.stdout).toContain("parent-a");
    expect(out.stdout).toContain("Forward");
    expect(out.stdout).toContain("Reverse");
  });

  test("--deps prints (none) when both arrays empty", async () => {
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext-b",
          version: "0.1.0",
          enabled: 1,
          forwardDeps: [],
          reverseDeps: [],
        },
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext-b"], ["info", "ext-b", "--deps"]);
    expect(out.stdout).toContain("(none)");
    expect(out.stdout).not.toContain("Forward");
    expect(out.stdout).not.toContain("Reverse");
  });
});

// ---------------------------------------------------------------------------
// runExtensionInfo — --deps with forward-only or reverse-only
// ---------------------------------------------------------------------------
describe("runExtensionInfo --deps — partial dep sets", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("--deps with only forward deps (no reverse) prints Forward section only", async () => {
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext-fwd",
          version: "1.0.0",
          enabled: 1,
          forwardDeps: [{ id: "dep-a", range: "^1.0.0" }],
          reverseDeps: [],
        },
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext-fwd"], ["info", "ext-fwd", "--deps"]);
    expect(out.stdout).toContain("Forward");
    expect(out.stdout).not.toContain("Reverse (required");
  });

  test("--deps with only reverse deps (no forward) prints Reverse section only", async () => {
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext-rev",
          version: "1.0.0",
          enabled: 1,
          forwardDeps: [],
          reverseDeps: [{ extensionId: "parent-x", range: "^2.0.0" }],
        },
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext-rev"], ["info", "ext-rev", "--deps"]);
    expect(out.stdout).toContain("Reverse");
    expect(out.stdout).not.toContain("Forward (this extension");
  });

  test("--deps with undefined dep arrays falls back to empty (no crash)", async () => {
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext-nodeps",
          version: "1.0.0",
          enabled: 1,
        },
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext-nodeps"], ["info", "ext-nodeps", "--deps"]);
    expect(out.stdout).toContain("(none)");
  });
});

describe("runExtensionRevoke", () => {
  beforeEach(() => {
    out.reset();
  });

  test("throws when the id is missing", async () => {
    const { client } = createMockIpcClient([]);
    await expect(runExtensionRevoke(client, [])).rejects.toThrow(/extension revoke <id>/);
  });

  test("calls extension.revokeRun and reports both outcomes", async () => {
    const { client, calls } = createMockIpcClient([
      { id: "x", revoked: true },
      { id: "x", revoked: false },
    ]);
    await runExtensionRevoke(client, ["x"]);
    await runExtensionRevoke(client, ["x"]);
    expect(calls[0]).toEqual({ method: "extension.revokeRun", params: { id: "x" } });
    expect(out.stdout).toContain("run approval revoked");
    expect(out.stdout).toContain("had no run approval");
  });
});
