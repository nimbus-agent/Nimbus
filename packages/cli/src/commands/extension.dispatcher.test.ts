import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearFixture, setFixture } from "../../test/helpers/cli-mocks.ts";
import { forceOwnerTty } from "../../test/helpers/owner-tty.ts";
import { runExtension, setupExtensionTests } from "./testing/extension.test-helpers.ts";

const { out } = setupExtensionTests();

beforeEach(() => {
  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    writable: true,
    value: true,
  });
});

describe("runExtension top-level dispatcher", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("--network on a subcommand other than approve refuses, in either form, before the gateway", async () => {
    setFixture({});
    for (const args of [
      ["audit", "--network", "a.example.com"],
      ["audit", "x", "--network=a.example.com"],
      ["list", "--network=none"],
      ["update", "x", "--network", "none"],
    ]) {
      await expect(runExtension(args)).rejects.toThrow(
        /--network is only for `nimbus extension approve`/,
      );
    }
  });

  test("throws when gateway state is unreadable", async () => {
    setFixture({});
    await expect(runExtension(["list"])).rejects.toThrow(/Gateway is not running/);
  });

  test("throws unknown subcommand EXTENSION_USAGE error when gateway running but sub unknown", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: "fake.sock" },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          calls.push({ method, params });
          return undefined;
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    await expect(runExtension(["__no_such_sub__"])).rejects.toThrow(/nimbus extension/);
  });

  test("keygen offline sub succeeds without gateway connection (returns, no throw)", async () => {
    // runExtension keygen dispatches via runExtensionOffline — no gateway needed
    const tmpDir = mkdtempSync(join(tmpdir(), "nimbus-ext-keygen-"));
    const outPath = join(tmpDir, `key-${Date.now()}`);
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Uint8Array): boolean => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    try {
      // runExtension with keygen — does NOT require a gateway
      await runExtension(["keygen", "--out", outPath]);
      expect(stdoutChunks.join("").trim().length).toBeGreaterThan(0);
    } finally {
      process.stdout.write = origWrite;
    }
  });

  test("sign offline sub — sign with missing args exits 2 via process.exit", async () => {
    // runExtensionSign with no dir returns 2 → runExtensionOffline calls process.exit(2)
    const origExit = process.exit.bind(process);
    process.exit = ((code?: number) => {
      throw new Error(`process.exit(${code ?? ""})`);
    }) as typeof process.exit;
    try {
      await expect(runExtension(["sign"])).rejects.toThrow("process.exit(2)");
    } finally {
      process.exit = origExit;
    }
  });

  test("publish --channel beta reaches runExtensionPublish intact", async () => {
    // `stripFlags` would drop `--channel <v>`; an invalid value proves the flag arrived, because
    // only runExtensionPublish itself can refuse it — before any git or network call.
    const origExit = process.exit.bind(process);
    const origErr = process.stderr.write.bind(process.stderr);
    const errChunks: string[] = [];
    process.exit = ((code?: number) => {
      throw new Error(`process.exit(${code ?? ""})`);
    }) as typeof process.exit;
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      errChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    try {
      await expect(
        runExtension([
          "publish",
          "ext-dir",
          "--registry-repo",
          "acme/registry",
          "--channel",
          "gamma",
        ]),
      ).rejects.toThrow("process.exit(2)");
      expect(errChunks.join("")).toContain("--channel must be stable or beta");
    } finally {
      process.exit = origExit;
      process.stderr.write = origErr;
    }
  });

  test("dispatches 'list' subcommand through gateway fixture ipcClient", async () => {
    const ipcCalls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: "fake.sock" },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          ipcCalls.push({ method, params });
          if (method === "extension.list") return { extensions: [] };
          return undefined;
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    await runExtension(["list"]);
    expect(ipcCalls.some((c) => c.method === "extension.list")).toBe(true);
    expect(out.stdout).toContain("(no extensions installed)");
  });

  test("dispatches '' (empty sub = list) through gateway fixture ipcClient", async () => {
    const ipcCalls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: "fake.sock" },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          ipcCalls.push({ method, params });
          if (method === "extension.list") return { extensions: [] };
          return undefined;
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    await runExtension([]);
    expect(ipcCalls.some((c) => c.method === "extension.list")).toBe(true);
  });

  test("dispatches 'enable' subcommand through gateway fixture ipcClient", async () => {
    const ipcCalls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: "fake.sock" },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          ipcCalls.push({ method, params });
          if (method === "extension.enable") return { ok: true };
          return undefined;
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    await runExtension(["enable", "my.ext"]);
    expect(ipcCalls.some((c) => c.method === "extension.enable")).toBe(true);
  });

  test("dispatches 'disable' subcommand through gateway fixture ipcClient", async () => {
    const ipcCalls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: "fake.sock" },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          ipcCalls.push({ method, params });
          if (method === "extension.disable") return { ok: true };
          return undefined;
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    await runExtension(["disable", "my.ext"]);
    expect(ipcCalls.some((c) => c.method === "extension.disable")).toBe(true);
  });

  test("the removed 'sync' subcommand is refused with the usage text and calls nothing", async () => {
    const ipcCalls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: "fake.sock" },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          ipcCalls.push({ method, params });
          return undefined;
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    await expect(runExtension(["sync"])).rejects.toThrow(/^Usage: nimbus extension/);
    expect(ipcCalls).toEqual([]);
  });

  test("dispatches 'info' subcommand through gateway fixture ipcClient", async () => {
    const ipcCalls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: "fake.sock" },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          ipcCalls.push({ method, params });
          if (method === "extension.info")
            return { extension: { id: "ext-a", version: "1.0.0", enabled: 1 } };
          if (method === "diag.snapshot") return {};
          return undefined;
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    await runExtension(["info", "ext-a"]);
    expect(ipcCalls.some((c) => c.method === "extension.info")).toBe(true);
  });

  test("dispatches 'install' subcommand with --yes through gateway fixture ipcClient", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    const ipcCalls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: "fake.sock" },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          ipcCalls.push({ method, params });
          if (method === "extension.install")
            return { id: "ext-a", version: "1.0.0", installPath: "/p" };
          return undefined;
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    const origIsTty = process.stdout.isTTY;
    try {
      await runExtension(["install", ".", "--yes"]);
      expect(ipcCalls.some((c) => c.method === "extension.install")).toBe(true);
    } finally {
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: origIsTty });
    }
  });

  test("dispatches 'remove' subcommand with --yes through gateway fixture ipcClient", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    const ipcCalls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: "fake.sock" },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          ipcCalls.push({ method, params });
          if (method === "extension.remove") return { ok: true };
          return undefined;
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    const origIsTty = process.stdout.isTTY;
    try {
      await runExtension(["remove", "ext-a", "--yes"]);
      expect(ipcCalls.some((c) => c.method === "extension.remove")).toBe(true);
    } finally {
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: origIsTty });
    }
  });

  test("dispatches 'update' subcommand through gateway fixture ipcClient", async () => {
    const ipcCalls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: "fake.sock" },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          ipcCalls.push({ method, params });
          if (method === "extension.checkForUpdates") return [];
          return undefined;
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    await runExtension(["update"]);
    expect(ipcCalls.some((c) => c.method === "extension.checkForUpdates")).toBe(true);
  });

  test("dispatches 'downgrade' subcommand — missing id returns 1 and exits via process.exit", async () => {
    // downgrade with no id returns exit code 1 → process.exit(1) via dispatchExtensionWithCode
    const restoreTty = forceOwnerTty();
    const origExit = process.exit.bind(process);
    process.exit = ((code?: number) => {
      throw new Error(`process.exit(${code ?? ""})`);
    }) as typeof process.exit;
    const ipcCalls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: "fake.sock" },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          ipcCalls.push({ method, params });
          return undefined;
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    try {
      await expect(runExtension(["downgrade"])).rejects.toThrow("process.exit(1)");
    } finally {
      restoreTty();
      process.exit = origExit;
      process.exitCode = 0;
    }
  });

  test("dispatches 'report' through the gateway: extension.info, then registry.info for its source", async () => {
    const ipcCalls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: "fake.sock" },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          ipcCalls.push({ method, params });
          if (method === "extension.info") {
            return { extension: { id: "acme/tool", version: "1.0.0", source_registry: "main" } };
          }
          if (method === "registry.info") return { reportUrl: "https://reports.example.com/form" };
          return undefined;
        },
        connect: async () => {},
        disconnect: async () => {},
      },
    });
    await runExtension(["report", "acme/tool"]);
    expect(ipcCalls.map((c) => c.method)).toEqual(["extension.info", "registry.info"]);
    expect(ipcCalls[1]?.params).toEqual({ id: "acme/tool", registry: "main", reportOnly: true });
  });

  // Note: testing per-handler logic is covered by the dedicated describe blocks above.
});
