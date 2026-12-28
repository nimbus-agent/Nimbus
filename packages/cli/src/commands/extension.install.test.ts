import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import {
  REQ,
  runExtensionInstall,
  setupExtensionTests,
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

describe("runExtensionInstall", () => {
  const origIsTty = process.stdout.isTTY;

  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: origIsTty,
    });
    clearFixture();
  });

  test("throws when source path missing", async () => {
    const { client } = createMockIpcClient([]);
    await expect(runExtensionInstall(client, ["install"], [])).rejects.toThrow(/extension install/);
  });

  test("refuses install without --yes in non-TTY mode", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: false,
    });
    const { client, calls } = createMockIpcClient([]);
    const refusal = await withProcessExitCode(async () => {
      await runExtensionInstall(client, ["install", "."], ["."]);
      expect(process.exitCode).toBe(2);
    });
    expect(refusal).toContain("nimbus extension install needs an interactive terminal");
    expect(calls).toHaveLength(0);
  });

  test("--yes happy path prints installed envelope", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: false,
    });
    const installed = { id: "new.ext", version: "1.0.0", installPath: "/somewhere" };
    const { client, calls } = createMockIpcClient([installed]);
    await runExtensionInstall(client, ["install", ".", "--yes"], ["."]);
    expect(calls[0]?.method).toBe("extension.install");
    expect(out.stdout).toContain("new.ext");
    expect(out.stdout).toContain("/somewhere");
  });

  test("a local install prints Needs: before the JSON when the result carries requirements", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    const { client } = createMockIpcClient([
      { id: "new.ext", version: "1.0.0", installPath: "/somewhere", connectorRequirements: [REQ] },
    ]);
    await runExtensionInstall(client, ["install", ".", "--yes"], ["."]);
    const needs = out.stdout.indexOf(
      "Needs:\n  github: not connected — run: nimbus connector auth github",
    );
    expect(needs).toBe(0);
  });

  test("propagates IPC errors with --yes", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: false,
    });
    const { client } = createMockIpcClient([new Error("install denied")]);
    await expect(runExtensionInstall(client, ["install", ".", "--yes"], ["."])).rejects.toThrow(
      /install denied/,
    );
  });

  test("-y short flag is honoured", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: false,
    });
    const { client, calls } = createMockIpcClient([{ id: "x", version: "1", installPath: "/p" }]);
    await runExtensionInstall(client, ["install", ".", "-y"], ["."]);
    expect(calls).toHaveLength(1);
  });

  test("TTY mode answers the GATEWAY's prompt interactively — no client-side confirm first", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: true,
    });
    const handlers = new Map<string, (params: unknown) => void>();
    const { client, calls } = createMockIpcClient(
      [{ id: "ext", version: "1", installPath: "/p" }],
      handlers,
    );
    await runExtensionInstall(client, ["install", "."], ["."]);
    expect(calls.map((c) => c.method)).toEqual(["extension.install"]);
    expect(handlers.has("consent.request")).toBe(true);
  });

  test("--yes approves the gateway's prompt on the owner's behalf", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: false,
    });
    const handlers = new Map<string, (params: unknown) => void>();
    const { client, calls, emit } = createMockIpcClient(
      [{ id: "ext", version: "1", installPath: "/p" }, {}],
      handlers,
    );
    await runExtensionInstall(client, ["install", ".", "--yes"], ["."]);
    emit("consent.request", { requestId: "r-1", prompt: "Type: extension.install" });
    await Bun.sleep(0);
    expect(calls[1]).toEqual({
      method: "consent.respond",
      params: { requestId: "r-1", approved: true, answerSource: "auto" },
    });
  });
});

describe("runExtensionInstall — path versus registry id", () => {
  const origIsTty = process.stdout.isTTY;
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: origIsTty });
  });

  test("install arg that looks like a path but does not exist reports a missing path", async () => {
    const { client, calls } = createMockIpcClient([]);
    for (const arg of ["./nope-ext", "../nope-ext", "~/nope-ext", "/nope/ext", "C:nope", "a\\b"]) {
      await expect(runExtensionInstall(client, ["install", arg], [arg])).rejects.toThrow(
        `no such file or directory: ${arg}`,
      );
    }
    expect(calls).toHaveLength(0);
  });

  test("--registry with an existing path is refused", async () => {
    const { client, calls } = createMockIpcClient([]);
    await expect(
      runExtensionInstall(client, ["install", ".", "--registry", "main"], ["."]),
    ).rejects.toThrow(/--registry applies to a registry install/);
    await expect(
      runExtensionInstall(client, ["install", ".", "--version", "1.0.0"], ["."]),
    ).rejects.toThrow(/--version applies to a registry install/);
    await expect(
      runExtensionInstall(
        client,
        ["install", ".", "--accept-publisher-key", "b".repeat(32)],
        ["."],
      ),
    ).rejects.toThrow(/--accept-publisher-key applies to a registry install/);
    expect(calls).toHaveLength(0);
  });

  test("an id goes to registry.install with its flags, answered by the interactive prompt", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const handlers = new Map<string, (params: unknown) => void>();
    const { client, calls } = createMockIpcClient(
      [
        {
          id: "acme.tool",
          version: "1.0.0",
          sourceRegistry: "main",
          rootFingerprint: "r".repeat(32),
          publisher: { id: "acme", fingerprint: "p".repeat(32) },
          installPath: "/p",
        },
      ],
      handlers,
    );
    await runExtensionInstall(
      client,
      [
        "install",
        "acme.tool",
        "--registry",
        "main",
        "--version",
        "1.0.0",
        "--channel",
        "beta",
        "--accept-publisher-key",
        "b".repeat(32),
      ],
      ["acme.tool"],
    );
    expect(calls).toEqual([
      {
        method: "registry.install",
        params: {
          id: "acme.tool",
          registry: "main",
          version: "1.0.0",
          channel: "beta",
          acceptPublisherKey: "b".repeat(32),
        },
      },
    ]);
    expect(handlers.has("consent.request")).toBe(true);
    expect(out.stdout).toContain(
      `installed acme.tool@1.0.0 from registry main (root ${"r".repeat(32)}), publisher acme (${"p".repeat(32)})`,
    );
  });

  test("a registry install prints Needs: after the approve line, before the JSON", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const { client } = createMockIpcClient([
      {
        id: "acme.tool",
        version: "1.0.0",
        sourceRegistry: "main",
        installPath: "/p",
        connectorRequirements: [REQ],
      },
    ]);
    await runExtensionInstall(client, ["install", "acme.tool"], ["acme.tool"]);
    const text = out.stdout;
    const approve = text.indexOf("Nothing runs until you approve it");
    const needs = text.indexOf(
      "Needs:\n  github: not connected — run: nimbus connector auth github",
    );
    expect(approve).toBeGreaterThanOrEqual(0);
    expect(needs).toBeGreaterThan(approve);
    expect(text.indexOf("{", needs)).toBeGreaterThan(needs);
  });

  test("a registry install with no requirements prints no Needs:", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const { client } = createMockIpcClient([
      { id: "acme.tool", version: "1.0.0", sourceRegistry: "main", installPath: "/p" },
    ]);
    await runExtensionInstall(client, ["install", "acme.tool"], ["acme.tool"]);
    expect(out.stdout).not.toContain("Needs:");
  });

  test("a registry install with no terminal sends nothing: exit 2 and the refusal (OR-P2-NOTTY)", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    const { client, calls } = createMockIpcClient([
      { id: "acme.tool", version: "1.0.0", sourceRegistry: "main", installPath: "/p" },
    ]);
    const refusal = await withProcessExitCode(async () => {
      await runExtensionInstall(client, ["install", "acme.tool"], ["acme.tool"]);
      expect(process.exitCode).toBe(2);
    });
    expect(refusal).toContain(
      "nimbus extension install needs an interactive terminal for owner approval",
    );
    expect(calls).toHaveLength(0);
  });

  test("prints each dependency and one approve hint", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const { client } = createMockIpcClient([
      {
        id: "com.example.tool",
        version: "2.0.0",
        sourceRegistry: "main",
        installPath: "/p",
        dependencies: [{ id: "com.example.dep", version: "1.2.0", registry: "main" }],
      },
    ]);
    await runExtensionInstall(client, ["install", "com.example.tool"], ["com.example.tool"]);
    expect(out.stdout).toContain(
      "  + com.example.dep@1.2.0 from registry main (installed as a dependency)",
    );
    expect(out.stdout).toContain(
      "Nothing runs until you approve it: nimbus extension approve com.example.dep && nimbus extension approve com.example.tool",
    );
  });

  test("prints the single approve hint with no dependencies", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const { client } = createMockIpcClient([
      {
        id: "com.example.tool",
        version: "2.0.0",
        sourceRegistry: "main",
        installPath: "/p",
        dependencies: [],
      },
    ]);
    await runExtensionInstall(client, ["install", "com.example.tool"], ["com.example.tool"]);
    expect(out.stdout).toContain(
      "Nothing runs until you approve it: nimbus extension approve com.example.tool",
    );
    expect(out.stdout).not.toContain("installed as a dependency");
  });

  test("--yes is refused for a registry install, before any call", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const { client, calls } = createMockIpcClient([]);
    await expect(
      runExtensionInstall(client, ["install", "acme.tool", "--yes"], ["acme.tool"]),
    ).rejects.toThrow(/--yes is not accepted for a registry install/);
    expect(calls).toHaveLength(0);
  });
});

describe("runExtensionInstall --publisher-key (T2 PR 2)", () => {
  const origIsTty = process.stdout.isTTY;

  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: origIsTty,
    });
    clearFixture();
  });

  test("forwards a relative --publisher-key resolved against this directory", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: false,
    });
    const { client, calls } = createMockIpcClient([
      { id: "ext-a", version: "1.0.0", installPath: "/p" },
    ]);
    await runExtensionInstall(
      client,
      ["install", ".", "--publisher-key", "keys/pub.key", "--yes"],
      ["."],
    );
    expect(calls[0]?.method).toBe("extension.install");
    expect(calls[0]?.params).toMatchObject({ publisherKeyPath: resolve("keys/pub.key") });
  });

  test("does NOT include publisherKeyPath when flag is absent", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: false,
    });
    const { client, calls } = createMockIpcClient([
      { id: "ext-a", version: "1.0.0", installPath: "/p" },
    ]);
    await runExtensionInstall(client, ["install", ".", "--yes"], ["."]);
    expect(calls[0]?.method).toBe("extension.install");
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params["publisherKeyPath"]).toBeUndefined();
  });
});
