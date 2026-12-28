import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import {
  printable,
  runExtensionApprove,
  setupExtensionTests,
  stripFlags,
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

describe("runExtensionApprove", () => {
  const origOut = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const origIn = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const restore = (
    s: NodeJS.ReadStream | NodeJS.WriteStream,
    d: PropertyDescriptor | undefined,
  ): void => {
    if (d === undefined) delete (s as { isTTY?: boolean }).isTTY;
    else Object.defineProperty(s, "isTTY", d);
  };
  const setTty = (v: boolean): void => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: v });
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: v });
  };
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    restore(process.stdout, origOut);
    restore(process.stdin, origIn);
  });

  test("throws when the id is missing", async () => {
    setTty(true);
    const { client } = createMockIpcClient([]);
    await expect(runExtensionApprove(client, ["approve"], [])).rejects.toThrow(
      /extension approve <id>/,
    );
  });

  test("refuses in non-TTY mode before any call — there is no --yes", async () => {
    setTty(false);
    const { client, calls } = createMockIpcClient([]);
    const refusal = await withProcessExitCode(async () => {
      await runExtensionApprove(client, ["approve", "x"], ["x"]);
      expect(process.exitCode).toBe(2);
    });
    expect(refusal).toContain("nimbus extension approve needs an interactive terminal");
    expect(calls).toHaveLength(0);
  });

  test("refuses --yes outright", async () => {
    setTty(true);
    const { client, calls } = createMockIpcClient([]);
    await expect(runExtensionApprove(client, ["approve", "x", "--yes"], ["x"])).rejects.toThrow(
      /no --yes/,
    );
    expect(calls).toHaveLength(0);
  });

  test("calls extension.approveRun, answers the prompt itself, and says how it starts", async () => {
    setTty(true);
    const handlers = new Map<string, (params: unknown) => void>();
    const { client, calls } = createMockIpcClient(
      [{ id: "x", serviceId: "ext_x", treeDigest: "ab".repeat(32), changed: true }],
      handlers,
    );
    await runExtensionApprove(client, ["approve", "x"], ["x"]);
    expect(calls[0]).toEqual({
      method: "extension.approveRun",
      params: { id: "x", modelAccess: false },
    });
    expect(handlers.has("consent.request")).toBe(true);
    expect(out.stdout).toContain("approved to run as ext_x");
    expect(out.stdout).not.toContain("Nothing runs it yet");
    expect(out.stdout).toContain("nimbus connector tools ext_x");
  });

  test("NIMBUS_SCRIPT_CONSENT_SOURCE cannot answer it", async () => {
    // `registerConsentFor({ kind: "prompt" })` would read this path at registration and throw
    // "script consent source not found". The prompt handler ignores it, so the call goes through.
    setTty(true);
    const prev = process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
    process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"] = join(tmpdir(), "nimbus-no-such-consent.jsonl");
    try {
      const { client, calls } = createMockIpcClient([
        { id: "x", serviceId: "ext_x", treeDigest: "ab".repeat(32), changed: true },
      ]);
      await runExtensionApprove(client, ["approve", "x"], ["x"]);
      expect(calls[0]?.method).toBe("extension.approveRun");
    } finally {
      if (prev === undefined) delete process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
      else process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"] = prev;
    }
  });

  test("an unchanged approval says so", async () => {
    setTty(true);
    const { client } = createMockIpcClient([
      { id: "x", serviceId: "ext_x", treeDigest: "ab".repeat(32), changed: false },
    ]);
    await runExtensionApprove(client, ["approve", "x"], ["x"]);
    expect(out.stdout).toContain("already approved");
  });

  test("--model, before or after the id, asks for model access and the output says it is on", async () => {
    setTty(true);
    for (const args of [
      ["approve", "--model", "a.b"],
      ["approve", "a.b", "--model"],
    ]) {
      out.reset();
      const { client, calls } = createMockIpcClient([
        {
          id: "a.b",
          serviceId: "ext_a_b",
          treeDigest: "ab".repeat(32),
          changed: true,
          modelAccess: true,
        },
      ]);
      await runExtensionApprove(client, args, stripFlags(args.slice(1)));
      expect(calls[0]).toEqual({
        method: "extension.approveRun",
        params: { id: "a.b", modelAccess: true },
      });
      expect(out.stdout).toContain("model access: on");
    }
  });

  test("an unchanged approval without --model says model access is off", async () => {
    setTty(true);
    const { client } = createMockIpcClient([
      {
        id: "x",
        serviceId: "ext_x",
        treeDigest: "ab".repeat(32),
        changed: false,
        modelAccess: false,
      },
    ]);
    await runExtensionApprove(client, ["approve", "x"], ["x"]);
    expect(out.stdout).toContain("already approved");
    expect(out.stdout).toContain("model access: off");
  });

  test('--network <a,b> sends the listed entries; --network none sends "none"; the output names the network', async () => {
    setTty(true);
    for (const [args, network, shown] of [
      [
        ["approve", "x", "--network", "a.example.com, b.example.com:993"],
        ["a.example.com", "b.example.com:993"],
        "network: a.example.com, b.example.com:993",
      ],
      [["approve", "--network", "none", "x"], "none", "network: none"],
    ] as const) {
      out.reset();
      const granted = network === "none" ? [] : [...network];
      const { client, calls } = createMockIpcClient([
        {
          id: "x",
          serviceId: "ext_x",
          treeDigest: "ab".repeat(32),
          changed: true,
          grants: { network: granted, read: [], write: [] },
        },
      ]);
      const argv = [...args];
      await runExtensionApprove(client, argv, stripFlags(argv.slice(1)));
      expect(calls[0]).toEqual({
        method: "extension.approveRun",
        params: { id: "x", modelAccess: false, network },
      });
      expect(out.stdout).toContain(shown);
    }
  });

  test("--network with no value, or with an empty entry, refuses before any call", async () => {
    setTty(true);
    for (const args of [
      ["approve", "x", "--network"],
      ["approve", "x", "--network", ""],
      ["approve", "x", "--network", "a.example.com,,b.example.com"],
      ["approve", "x", "--network", "--model"],
    ]) {
      const { client, calls } = createMockIpcClient([]);
      await expect(runExtensionApprove(client, args, stripFlags(args.slice(1)))).rejects.toThrow(
        /--network/,
      );
      expect(calls).toHaveLength(0);
    }
  });

  test("stripFlags drops --network and its value, so the id stays the first positional", () => {
    expect(stripFlags(["--network", "a.example.com", "x"])).toEqual(["x"]);
    expect(stripFlags(["--network=a.example.com", "x"])).toEqual(["x"]);
  });

  test("--network=<a,b|none> is read, never silently ignored", async () => {
    setTty(true);
    for (const [args, network] of [
      [
        ["approve", "x", "--network=a.example.com,b.example.com:993"],
        ["a.example.com", "b.example.com:993"],
      ],
      [["approve", "--network=none", "x"], "none"],
    ] as const) {
      const { client, calls } = createMockIpcClient([
        { id: "x", serviceId: "ext_x", treeDigest: "ab".repeat(32), changed: true },
      ]);
      const argv = [...args];
      await runExtensionApprove(client, argv, stripFlags(argv.slice(1)));
      expect(calls[0]).toEqual({
        method: "extension.approveRun",
        params: { id: "x", modelAccess: false, network },
      });
    }
  });

  test("the granted network is printed through the host sanitiser", async () => {
    setTty(true);
    const { client } = createMockIpcClient([
      {
        id: "x",
        serviceId: "ext_x",
        treeDigest: "ab".repeat(32),
        changed: true,
        grants: { network: ["evil\u001b[2J.example.com:993"], read: [], write: [] },
      },
    ]);
    const argv = ["approve", "x", "--network", "evil.example.com:993"];
    await runExtensionApprove(client, argv, stripFlags(argv.slice(1)));
    expect(out.stdout).not.toContain("\u001b");
    expect(out.stdout).toContain("network: evil??2J.example.com:993");
  });

  test("--network= with no value refuses before any call", async () => {
    setTty(true);
    const { client, calls } = createMockIpcClient([]);
    const args = ["approve", "x", "--network="];
    await expect(runExtensionApprove(client, args, stripFlags(args.slice(1)))).rejects.toThrow(
      /--network needs a value/,
    );
    expect(calls).toHaveLength(0);
  });

  test("--network given twice (in either form) refuses before any call, saying so", async () => {
    setTty(true);
    for (const args of [
      ["approve", "x", "--network", "a.example.com", "--network", "b.example.com"],
      ["approve", "x", "--network=a.example.com", "--network", "b.example.com"],
      ["approve", "x", "--network=a.example.com", "--network=none"],
    ]) {
      const { client, calls } = createMockIpcClient([]);
      await expect(runExtensionApprove(client, args, stripFlags(args.slice(1)))).rejects.toThrow(
        "--network was given more than once; give it once.",
      );
      expect(calls).toHaveLength(0);
    }
  });

  test("a refused --network entry echoed by the gateway is printed with no control or bidi character", async () => {
    setTty(true);
    const esc = String.fromCodePoint(0x1b);
    const rlo = String.fromCodePoint(0x202e);
    const hostile = `a${esc}[31m${rlo}.example.com`;
    const { client } = createMockIpcClient([
      new Error(
        `ERR_EXTENSION_GRANT_NETWORK_UNDECLARED: "${hostile}" is not a network entry this extension declares; --network can only remove declared entries`,
      ),
    ]);
    const args = ["approve", "x", "--network", hostile];
    let caught: unknown;
    try {
      await runExtensionApprove(client, args, stripFlags(args.slice(1)));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('"a?[31m?.example.com" is not a network entry');
    expect(message).not.toContain(esc);
    expect(message).not.toContain(rlo);
  });

  test("printable keeps ordinary text and marks each control or invisible character", () => {
    expect(printable("api.example.com:443, b")).toBe("api.example.com:443, b");
    expect(printable(`x${String.fromCodePoint(0x7)}y${String.fromCodePoint(0x200b)}z`)).toBe(
      "x?y?z",
    );
  });

  test("a missing id names the --model flag in the usage", async () => {
    setTty(true);
    const { client } = createMockIpcClient([]);
    await expect(runExtensionApprove(client, ["approve"], [])).rejects.toThrow(
      "Usage: nimbus extension approve <id> [--model] [--network <a,b|none>]",
    );
  });

  describe("the extension's sync status", () => {
    const DIGEST = "ab".repeat(32);
    const APPROVED_LINE = `x: approved to run as ext_x (tree digest ${DIGEST}; model access: off). It starts on first use: \`nimbus connector tools ext_x\`.\n`;
    const approved = (syncServiceId?: string, changed = true): Record<string, unknown> => ({
      id: "x",
      serviceId: "ext_x",
      treeDigest: DIGEST,
      changed,
      modelAccess: false,
      ...(syncServiceId !== undefined && { syncServiceId }),
    });

    test("a paused sync says so, after the approval line", async () => {
      setTty(true);
      const { client, calls } = createMockIpcClient([
        approved("ext_x"),
        [{ serviceId: "ext_x", status: "paused", lastError: "sandbox helper missing" }],
      ]);
      await runExtensionApprove(client, ["approve", "x"], ["x"]);
      expect(calls[1]?.method).toBe("connector.listStatus");
      expect(out.stdout).toContain("approved to run as ext_x");
      expect(out.stdout).toContain("sync is paused: sandbox helper missing");
      expect(out.stdout).toBe(
        `${APPROVED_LINE}x: approved, but sync is paused: sandbox helper missing. Run \`nimbus connector status ext_x\` for details.\n`,
      );
    });

    test("an unchanged approval also says the sync is paused", async () => {
      setTty(true);
      const { client } = createMockIpcClient([
        approved("ext_x", false),
        [{ serviceId: "ext_x", healthState: "paused", lastError: null }],
      ]);
      await runExtensionApprove(client, ["approve", "x"], ["x"]);
      expect(out.stdout).toContain("already approved");
      expect(out.stdout).toContain(
        "x: approved, but sync is paused. Run `nimbus connector status ext_x` for details.",
      );
    });

    test("a bound extension's sync is read under its index id", async () => {
      setTty(true);
      const { client } = createMockIpcClient([
        { ...approved("readwise"), serviceId: "ext_readwise" },
        [
          { serviceId: "ext_readwise", status: "running" },
          { serviceId: "readwise", status: "paused", lastError: "no sandbox" },
        ],
      ]);
      await runExtensionApprove(client, ["approve", "x"], ["x"]);
      expect(out.stdout).toContain(
        "x: approved, but sync is paused: no sandbox. Run `nimbus connector status readwise` for details.",
      );
    });

    test("a running sync adds nothing", async () => {
      setTty(true);
      const { client, calls } = createMockIpcClient([
        approved("ext_x"),
        [{ serviceId: "ext_x", status: "ok" }],
      ]);
      await runExtensionApprove(client, ["approve", "x"], ["x"]);
      expect(calls).toHaveLength(2);
      expect(out.stdout).toBe(APPROVED_LINE);
    });

    test("no sync means no status call and the same output", async () => {
      setTty(true);
      const { client, calls } = createMockIpcClient([approved()]);
      await runExtensionApprove(client, ["approve", "x"], ["x"]);
      expect(calls).toHaveLength(1);
      expect(out.stdout).toBe(APPROVED_LINE);
    });

    test("a failing status read adds nothing and does not fail the approval", async () => {
      setTty(true);
      const { client, calls } = createMockIpcClient([
        approved("ext_x"),
        new Error("gateway went away"),
      ]);
      await runExtensionApprove(client, ["approve", "x"], ["x"]);
      expect(calls).toHaveLength(2);
      expect(out.stdout).toBe(APPROVED_LINE);
    });

    test("the paused reason is control-stripped", async () => {
      setTty(true);
      const { client } = createMockIpcClient([
        approved("ext_x"),
        [{ serviceId: "ext_x", status: "paused", lastError: "\u001b[31mred\u001b[0m reason" }],
      ]);
      await runExtensionApprove(client, ["approve", "x"], ["x"]);
      expect(out.stdout).toContain("sync is paused: ");
      expect(out.stdout).not.toContain("\u001b");
    });
  });
});
