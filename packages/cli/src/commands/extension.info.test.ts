import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import {
  formatExtensionInfoHuman,
  REQ,
  runExtensionInfo,
  setupExtensionTests,
} from "./testing/extension.test-helpers.ts";

const { out } = setupExtensionTests();

beforeEach(() => {
  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    writable: true,
    value: true,
  });
});

describe("runExtensionInfo", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("throws when id missing", async () => {
    const { client } = createMockIpcClient([]);
    await expect(runExtensionInfo(client, [], [])).rejects.toThrow(/extension info/);
  });

  test("asks extension.info for connector requirements", async () => {
    const { client, calls } = createMockIpcClient([
      { extension: { id: "ext1", version: "1.2.3", enabled: 1 } },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext1"], ["info", "ext1"]);
    expect(calls[0]).toEqual({
      method: "extension.info",
      params: { id: "ext1", includeRequires: true },
    });
  });

  test("prints labelled lines for the extension + sandbox cap", async () => {
    const { client } = createMockIpcClient([
      { extension: { id: "ext1", version: "1.2.3", enabled: 1 } },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext1"], ["info", "ext1"]);
    expect(out.stdout).toContain("Extension: ext1");
    expect(out.stdout).toContain("Version:   1.2.3");
    expect(out.stdout).toContain("Enabled:   yes");
    expect(out.stdout).toContain("Network isolation: per-host");
  });

  // The object the gateway test (`automation-rpc.extension-install.test.ts`, "runs the self-write
  // check") asserted.
  const GATEWAY_ACCESS = {
    networkReach: "network access to a.com",
    fileAccess:
      "reads none · writes /x/installed (can't run here: overlaps the extension's own files)",
    canRunHere: false,
    checked: true,
  };

  test("prints License and Funding after the publisher block, cleaned", async () => {
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext1",
          version: "1.2.3",
          enabled: 1,
          license: "MIT",
          funding: [
            {
              url: "https://github.com/sponsors/a",
              label: `A${String.fromCodePoint(0x1b)}[2J`,
            },
          ],
        },
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext1"], ["info", "ext1"]);
    const lines = out.stdout.split("\n");
    const pub = lines.findIndex((l) => l.startsWith("Publisher:"));
    const lic = lines.indexOf("License: MIT");
    expect(lic).toBeGreaterThan(pub);
    expect(lines[lic + 1]).toBe("Funding:");
    expect(lines[lic + 2]).toBe("  1. A[2J https://github.com/sponsors/a");
  });

  test("prints reach and files above the network isolation line, escaped", async () => {
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext1",
          version: "1.2.3",
          enabled: 1,
          access: {
            ...GATEWAY_ACCESS,
            networkReach: "network access to a.com\u001b[2J\nFiles: forged",
          },
        },
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext1"], ["info", "ext1"]);
    const lines = out.stdout.split("\n");
    const reach = lines.findIndex((l) => l.startsWith("Reach on this machine: "));
    expect(reach).toBeGreaterThan(-1);
    expect(lines[reach]).not.toContain("\u001b");
    expect(lines.filter((l) => l.startsWith("Files: "))).toEqual([
      `Files: ${GATEWAY_ACCESS.fileAccess}`,
    ]);
    expect(lines.findIndex((l) => l.startsWith("Files: "))).toBe(reach + 1);
    expect(lines[reach + 2]).toContain("Network isolation: per-host");
  });

  test("an older gateway sends no access and no reach line prints", async () => {
    const { client } = createMockIpcClient([
      { extension: { id: "ext1", version: "1.2.3", enabled: 1 } },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext1"], ["info", "ext1"]);
    expect(out.stdout).not.toContain("Reach on this machine");
    expect(out.stdout).not.toContain("Files:");
  });

  // The texts the gateway test (`automation-rpc.extension-read.test.ts`, "a local install states
  // its own evidence") asserted.
  test("a local install prints its four evidence lines", async () => {
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext1",
          version: "1.2.3",
          enabled: 1,
          evidence: {
            baseline: { state: "none", why: "local", text: "not run (from a local folder)" },
            tested: {
              state: "not-evaluated",
              why: "local",
              text: "not evaluated (from a local folder)",
            },
            history: { state: "none", text: "none (from a local folder)" },
            checked: { state: "none", text: "no checks published" },
          },
        },
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext1"], ["info", "ext1"]);
    expect(out.stdout).toContain("Baseline: not run (from a local folder)");
    expect(out.stdout).toContain("Tested: not evaluated (from a local folder)");
    expect(out.stdout).toContain("History: none (from a local folder)");
    expect(out.stdout).toContain("Checked: no checks published");
  });

  test("a registry-sourced install says where its evidence is read, and starts no read", async () => {
    const { client } = createMockIpcClient([
      { extension: { id: "ext1", version: "1.2.3", enabled: 1, evidenceIn: "main" } },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext1"], ["info", "ext1"]);
    expect(out.stdout).toContain(
      "Baseline, tested, history, checks: read from main: nimbus extension info ext1 --registry main\n",
    );
    expect(out.stdout).not.toMatch(/^(Baseline|Tested|History|Checked): /m);
  });

  test("prints Requires: with the requirement lines when the extension has some", async () => {
    const { client } = createMockIpcClient([
      { extension: { id: "ext5", version: "1.0", enabled: 1, requires: [REQ] } },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext5"], ["info", "ext5"]);
    expect(out.stdout).toContain(
      "Requires:\n  github: not connected — run: nimbus connector auth github",
    );
  });

  test("prints no Requires: block when there is none", async () => {
    const { client } = createMockIpcClient([
      { extension: { id: "ext6", version: "1.0", enabled: 1, requires: [] } },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext6"], ["info", "ext6"]);
    expect(out.stdout).not.toContain("Requires:");
  });

  test("appends message when needs_reinstall is true", async () => {
    const { client } = createMockIpcClient([
      {
        extension: { id: "ext2", version: "0.1", enabled: 0, needs_reinstall: true },
        message: "Please reinstall this extension.",
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext2"], ["info", "ext2"]);
    expect(out.stdout).toContain("Please reinstall this extension.");
    expect(out.stdout).toContain("Enabled:   no");
  });

  test("--json prints combined envelope", async () => {
    const { client } = createMockIpcClient([
      { extension: { id: "ext3", version: "1.0", enabled: 1 } },
      { sandbox: { platform_capabilities: { network: "all_or_nothing", reason: "no bwrap" } } },
    ]);
    await runExtensionInfo(client, ["ext3"], ["info", "ext3", "--json"]);
    const parsed = JSON.parse(out.stdout.trimEnd());
    expect(parsed.extension.id).toBe("ext3");
    expect(parsed.sandbox.platform_capabilities.network).toBe("all_or_nothing");
  });

  test("--json still prints when sandbox posture is null", async () => {
    const { client } = createMockIpcClient([
      { extension: { id: "ext4", version: "1.0", enabled: 1 } },
      new Error("diag failed"),
    ]);
    await runExtensionInfo(client, ["ext4"], ["info", "ext4", "--json"]);
    const parsed = JSON.parse(out.stdout.trimEnd());
    expect(parsed.sandbox).toBeNull();
  });

  test("propagates IPC errors on extension.info", async () => {
    const { client } = createMockIpcClient([new Error("not found")]);
    await expect(runExtensionInfo(client, ["missing"], ["info", "missing"])).rejects.toThrow(
      /not found/,
    );
  });
});

describe("formatExtensionInfoHuman (T2 PR 2)", () => {
  test("shows Publisher section with id + truncated key for signed extensions", () => {
    const formatted = formatExtensionInfoHuman({
      id: "ext-a",
      version: "1.0.0",
      publisher: { id: "pub-a", key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
    });
    expect(formatted).toMatch(/Publisher:\s+pub-a/);
    expect(formatted).toContain("AAAAAAAAAAAAAAAA…");
  });

  test("shows (unsigned) for unsigned extensions", () => {
    const formatted = formatExtensionInfoHuman({ id: "ext-b", version: "0.5.1" });
    expect(formatted).toMatch(/Publisher:\s+\(unsigned\)/);
  });
});

describe("runExtensionInfo publisher (T2 PR 2)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("human output includes Publisher section with truncated key", async () => {
    const fullKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext-a",
          version: "1.0.0",
          enabled: 1,
          publisher: { id: "pub-a", key: fullKey },
        },
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext-a"], ["info", "ext-a"]);
    expect(out.stdout).toMatch(/Publisher:\s+pub-a/);
    expect(out.stdout).toContain("AAAAAAAAAAAAAAAA…");
    expect(out.stdout).not.toContain(fullKey);
  });

  test("human output shows (unsigned) when publisher absent", async () => {
    const { client } = createMockIpcClient([
      { extension: { id: "ext-b", version: "0.5.1", enabled: 1 } },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext-b"], ["info", "ext-b"]);
    expect(out.stdout).toMatch(/Publisher:\s+\(unsigned\)/);
  });

  test("a signature-disabled extension says WHY next to Enabled: no", async () => {
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext-tampered",
          version: "2.0.0",
          enabled: 0,
          signature_disabled: true,
          disabled_reason: "signature_failed",
          publisher: { id: "pub-a", key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
        },
        message: "Extension ext-tampered v2.0.0 failed signature verification (signature_failed).",
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext-tampered"], ["info", "ext-tampered"]);
    expect(out.stdout).toMatch(
      /Enabled:\s+no\s+\(signature verification failed: signature_failed\)/,
    );
    // The gateway's remediation text is printed verbatim rather than re-authored here — one
    // definition of the advice, in `hard-disable.ts`.
    expect(out.stdout).toContain("failed signature verification (signature_failed)");
  });

  test("a plainly-disabled extension says only 'no'", async () => {
    const { client } = createMockIpcClient([
      { extension: { id: "ext-off", version: "1.0.0", enabled: 0 } },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext-off"], ["info", "ext-off"]);
    expect(out.stdout).toMatch(/Enabled:\s+no\s*\n/);
    expect(out.stdout).not.toContain("signature verification failed");
  });

  test("--json output includes full publisher.key (not truncated)", async () => {
    const fullKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext-a",
          version: "1.0.0",
          enabled: 1,
          publisher: { id: "pub-a", key: fullKey },
        },
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext-a"], ["info", "ext-a", "--json"]);
    const parsed = JSON.parse(out.stdout.trimEnd()) as {
      extension: { publisher: { id: string; key: string } };
    };
    expect(parsed.extension.publisher.id).toBe("pub-a");
    expect(parsed.extension.publisher.key).toBe(fullKey);
  });
});

// ---------------------------------------------------------------------------
// runExtensionInfo — publisher with no key string (the unsigned branch in print)
// ---------------------------------------------------------------------------
describe("runExtensionInfo — publisher without key", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("shows (unsigned) when publisher exists but key is not a string", async () => {
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext-nokey",
          version: "1.0.0",
          enabled: 1,
          publisher: { id: "pub-a" },
        },
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext-nokey"], ["info", "ext-nokey"]);
    expect(out.stdout).toContain("Publisher: (unsigned)");
  });

  test("a signed extension states whether its publisher is verified (R6)", async () => {
    const { client } = createMockIpcClient([
      {
        extension: {
          id: "ext-v",
          version: "1.0.0",
          enabled: 1,
          publisher: { id: "pub-a", key: `${"A".repeat(43)}=` },
          verifiedPublisher: { github: "pub-dev", verifiedAt: "2026-10-20T00:00:00Z" },
        },
      },
      { sandbox: { platform_capabilities: { network: "per_host", reason: null } } },
    ]);
    await runExtensionInfo(client, ["ext-v"], ["info", "ext-v"]);
    expect(out.stdout).toContain("Verified publisher: @pub-dev (verified 2026-10-20)");
  });
});
