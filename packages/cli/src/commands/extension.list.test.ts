import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import {
  formatBlockLines,
  formatEnabledLine,
  formatExtensionListTable,
  formatRunLine,
  runExtensionList,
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

describe("runExtensionList", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("prints (no extensions installed) when list empty", async () => {
    const { client, calls } = createMockIpcClient([{ extensions: [] }]);
    await runExtensionList(client, ["list"]);
    expect(calls[0]?.method).toBe("extension.list");
    expect(calls[0]?.params).toEqual({});
    expect(out.stdout).toContain("(no extensions installed)");
  });

  test("renders tabular rows + preserves [needs-reinstall] annotation lines", async () => {
    const { client } = createMockIpcClient([
      {
        extensions: [
          { id: "a.b", version: "1.0.0", enabled: 1 },
          { id: "c.d", version: "2.0.0", enabled: 0 },
          { id: "e.f", version: "3.0.0", enabled: 1, needs_reinstall: true },
        ],
      },
    ]);
    await runExtensionList(client, ["list"]);
    expect(out.stdout).toMatch(/ID\s+Version\s+Publisher\s+Status/);
    expect(out.stdout).toContain("a.b");
    expect(out.stdout).toContain("1.0.0");
    expect(out.stdout).toContain("c.d");
    expect(out.stdout).toContain("disabled");
    expect(out.stdout).toContain("(unsigned)");
    expect(out.stdout).toContain("e.f@3.0.0 [needs-reinstall]");
  });

  test("annotates a signature-disabled row with its reason, distinctly from needs-reinstall", async () => {
    const { client } = createMockIpcClient([
      {
        extensions: [
          { id: "a.b", version: "1.0.0", enabled: 0 },
          { id: "c.d", version: "2.0.0", enabled: 1, needs_reinstall: true },
          {
            id: "e.f",
            version: "3.0.0",
            enabled: 0,
            signature_disabled: true,
            disabled_reason: "signature_failed",
          },
        ],
      },
    ]);
    await runExtensionList(client, ["list"]);
    expect(out.stdout).toContain("c.d@2.0.0 [needs-reinstall]");
    expect(out.stdout).toContain("e.f@3.0.0 [signature: signature_failed]");
    // The plainly-disabled row gets no annotation line at all — that is the contrast the whole
    // feature exists to draw.
    expect(out.stdout).not.toContain("a.b@1.0.0 [");
  });

  test("--filter is forwarded as params.filter", async () => {
    const { client, calls } = createMockIpcClient([{ extensions: [] }]);
    await runExtensionList(client, ["list", "--filter", "needs-reinstall"]);
    expect(calls[0]?.params).toEqual({ filter: "needs-reinstall" });
  });

  test("--json prints the envelope with a null networkFindings when audit is unavailable", async () => {
    const envelope = { extensions: [{ id: "x", version: "1", enabled: 1 }] };
    const { client } = createMockIpcClient([envelope, new Error("no audit")]);
    await runExtensionList(client, ["list", "--json"]);
    const expected = { extensions: [{ ...envelope.extensions[0], networkFindings: null }] };
    expect(out.stdout.trimEnd()).toBe(JSON.stringify(expected, undefined, 2));
  });

  test("propagates IPC errors", async () => {
    const { client } = createMockIpcClient([new Error("ipc down")]);
    await expect(runExtensionList(client, ["list"])).rejects.toThrow(/ipc down/);
  });
});

describe("formatExtensionListTable (T2 PR 2)", () => {
  test("renders header with ID | Version | Publisher | Status", () => {
    const formatted = formatExtensionListTable(
      [
        { id: "ext-a", version: "1.0.0", enabled: 1, publisher: { id: "pub-a", key: "AAA" } },
        { id: "ext-b", version: "0.5.1", enabled: 1 },
      ],
      { isTty: false, noColor: true },
    );
    expect(formatted).toMatch(/ID\s+Version\s+Publisher\s+Status/);
    expect(formatted).toContain("ext-a");
    expect(formatted).toContain("pub-a");
    expect(formatted).toContain("(unsigned)");
  });

  test("a verified publisher is marked after its id (R6)", () => {
    const formatted = formatExtensionListTable(
      [
        {
          id: "ext-a",
          version: "1.0.0",
          enabled: 1,
          publisher: { id: "pub-a", key: "AAA" },
          verifiedPublisher: { github: "pub-dev", verifiedAt: "2026-10-20T00:00:00Z" },
        },
        { id: "ext-c", version: "1.0.0", enabled: 1, publisher: { id: "pub-c", key: "CCC" } },
      ],
      { isTty: false, noColor: true },
    );
    expect(formatted).toContain("pub-a ✓ @pub-dev");
    expect(formatted).not.toContain("pub-c ✓");
  });

  test("(unsigned) is wrapped in ANSI dim-yellow on TTY with NO_COLOR unset", () => {
    const formatted = formatExtensionListTable([{ id: "ext-b", version: "0.5.1", enabled: 1 }], {
      isTty: true,
      noColor: false,
    });
    const ESC = String.fromCodePoint(27);
    expect(formatted).toMatch(new RegExp(String.raw`${ESC}\[2;33m\(unsigned\)\s*${ESC}\[0m`));
  });

  test("NO_COLOR=1 (noColor=true) disables ANSI codes even on TTY", () => {
    const formatted = formatExtensionListTable([{ id: "ext-b", version: "0.5.1", enabled: 1 }], {
      isTty: true,
      noColor: true,
    });
    const ESC = String.fromCodePoint(27);
    expect(formatted).not.toMatch(new RegExp(String.raw`${ESC}\[`));
  });

  test("disabled row shows 'disabled' in Status column", () => {
    const formatted = formatExtensionListTable([{ id: "ext-c", version: "1.0.0", enabled: 0 }], {
      isTty: false,
      noColor: true,
    });
    expect(formatted).toContain("disabled");
  });
});

describe("formatExtensionListTable — signature-disabled is distinguishable (I16)", () => {
  // The acceptance criterion for closing the I16 surfacing gap: a user must be able to tell
  // "I disabled this" from "this failed integrity verification at startup" without reading the
  // audit log. Both rows below are `enabled: 0`; the ONLY difference is signatureDisabled.
  const ROWS = [
    { id: "ext.manual", version: "1.0.0", enabled: 0 },
    { id: "ext.tampered", version: "2.0.0", enabled: 0, signatureDisabled: true },
  ] as const;

  test("the two disabled rows do not render the same Status", () => {
    const formatted = formatExtensionListTable([...ROWS], { isTty: false, noColor: true });
    const manual = formatted.split("\n").find((l) => l.startsWith("ext.manual")) ?? "";
    const tampered = formatted.split("\n").find((l) => l.startsWith("ext.tampered")) ?? "";
    expect(manual).not.toBe("");
    expect(tampered).not.toBe("");
    expect(manual.trimEnd().endsWith("disabled")).toBe(true);
    expect(tampered).toContain("disabled (signature)");
  });

  test("the publisher column is NOT the signal — an unsigned row is not signature-disabled", () => {
    // `(unsigned)` means "this manifest declares no publisher", which is the normal state of
    // every unsigned extension and says nothing about verification having FAILED. Conflating the
    // two would mark most of a healthy install red.
    const formatted = formatExtensionListTable(
      [{ id: "ext.manual", version: "1.0.0", enabled: 0 }],
      {
        isTty: false,
        noColor: true,
      },
    );
    expect(formatted).toContain("(unsigned)");
    expect(formatted).not.toContain("disabled (signature)");
  });

  test("signature-disabled status is ANSI red on a TTY and plain under NO_COLOR", () => {
    const ESC = String.fromCodePoint(27);
    const colored = formatExtensionListTable(
      [{ id: "ext.tampered", version: "2.0.0", enabled: 0, signatureDisabled: true }],
      { isTty: true, noColor: false },
    );
    expect(colored).toMatch(new RegExp(String.raw`${ESC}\[1;31mdisabled \(signature\)`));
    const plain = formatExtensionListTable(
      [{ id: "ext.tampered", version: "2.0.0", enabled: 0, signatureDisabled: true }],
      { isTty: true, noColor: true },
    );
    expect(plain).not.toMatch(new RegExp(String.raw`${ESC}\[`));
    expect(plain).toContain("disabled (signature)");
  });
});

describe("formatEnabledLine (I16)", () => {
  test("enabled reads 'yes'", () => {
    expect(formatEnabledLine({ enabled: 1 })).toBe("yes");
  });

  test("owner-disabled reads exactly 'no', with no reason invented", () => {
    expect(formatEnabledLine({ enabled: 0 })).toBe("no");
  });

  test("signature-disabled names the reason on the same line", () => {
    expect(
      formatEnabledLine({
        enabled: 0,
        signature_disabled: true,
        disabled_reason: "publisher_key_mismatch",
      }),
    ).toBe("no  (signature verification failed: publisher_key_mismatch)");
  });

  test("a signature_disabled row with no reason still says a check failed", () => {
    // Defensive: the gateway always sends both together, but printing a bare `no` here would
    // silently re-open the exact gap this closes.
    expect(formatEnabledLine({ enabled: 0, signature_disabled: true })).toBe(
      "no  (signature verification failed: unknown)",
    );
  });
});

describe("runExtensionList --tree (T2 PR 4)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("--tree fetches per-extension info and renders via renderTree", async () => {
    const { client, calls } = createMockIpcClient([
      {
        extensions: [
          { id: "ext-a", version: "1.0.0", enabled: 1 },
          { id: "ext-b", version: "2.0.0", enabled: 1 },
        ],
      },
      { extension: { forwardDeps: [{ id: "ext-b", range: "^2.0.0" }] } },
      { extension: { forwardDeps: [] } },
    ]);
    await runExtensionList(client, ["list", "--tree"]);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.method).toBe("extension.list");
    expect(calls[1]?.method).toBe("extension.info");
    expect(calls[2]?.method).toBe("extension.info");
    expect(out.stdout).toContain("ext-a");
    expect(out.stdout).toContain("ext-b");
  });

  test("--tree falls back to leaf node when extension.info throws", async () => {
    const { client } = createMockIpcClient([
      { extensions: [{ id: "ext-z", version: "0.1.0", enabled: 1 }] },
      new Error("info unavailable"),
    ]);
    await runExtensionList(client, ["list", "--tree"]);
    expect(out.stdout).toContain("ext-z");
  });
});

// ---------------------------------------------------------------------------
// runExtensionList — additional branch coverage
// ---------------------------------------------------------------------------
describe("runExtensionList — additional branches", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  test("table row uses enabled=1 when r.enabled is undefined (??1 default)", async () => {
    const { client } = createMockIpcClient([
      {
        extensions: [{ id: "my.ext", version: "1.0.0" }],
      },
    ]);
    await runExtensionList(client, ["list"]);
    expect(out.stdout).toContain("enabled");
    expect(out.stdout).toContain("my.ext");
  });

  test("table row with publisher set renders publisher id (not (unsigned))", async () => {
    const { client } = createMockIpcClient([
      {
        extensions: [
          { id: "pub.ext", version: "2.0.0", enabled: 1, publisher: { id: "acme", key: "k" } },
        ],
      },
    ]);
    await runExtensionList(client, ["list"]);
    expect(out.stdout).toContain("acme");
    expect(out.stdout).not.toContain("(unsigned)");
  });
});

// ---------------------------------------------------------------------------
// formatExtensionListTable — boolean enabled branch
// ---------------------------------------------------------------------------
describe("formatExtensionListTable — boolean enabled", () => {
  test("enabled=true renders 'enabled'", () => {
    const formatted = formatExtensionListTable([{ id: "x", version: "1.0.0", enabled: true }], {
      isTty: false,
      noColor: true,
    });
    expect(formatted).toContain("enabled");
    expect(formatted).not.toContain("disabled");
  });

  test("enabled=false renders 'disabled'", () => {
    const formatted = formatExtensionListTable([{ id: "x", version: "1.0.0", enabled: false }], {
      isTty: false,
      noColor: true,
    });
    expect(formatted).toContain("disabled");
  });
});

describe("run state in human output", () => {
  test("the Run column appears only when rows carry a runState", () => {
    const withRun = formatExtensionListTable(
      [{ id: "ext-a", version: "1.0.0", enabled: 1, runState: "grant_stale" }],
      { isTty: false, noColor: true },
    );
    expect(withRun).toMatch(/ID\s+Version\s+Publisher\s+Status\s+Run/);
    expect(withRun).toContain("grant_stale");
    const without = formatExtensionListTable([{ id: "ext-a", version: "1.0.0", enabled: 1 }], {
      isTty: false,
      noColor: true,
    });
    expect(without).not.toMatch(/\bRun\b/);
  });

  test("formatBlockLines: a starter pack's blocks never suggest approving it", () => {
    const block = {
      statementId: "s1",
      kind: "extension.takedown",
      issuer: "nimbus",
      registry: null,
      reason: "malware",
      issuedAt: "2026-10-26T12:00:00Z",
    };
    const lines = formatBlockLines("acme.pack", [block], "starter-pack");
    expect(lines).toHaveLength(1);
    expect(lines.join(" ")).not.toContain("approve");
    expect(formatBlockLines("acme.tool", [block], "extension").at(-1)).toContain(
      "nimbus extension approve acme.tool",
    );
  });

  test("formatBlockLines (I48): one line per block, issuer named, the override last", () => {
    expect(formatBlockLines("a", [])).toEqual([]);
    const lines = formatBlockLines("acme.tool", [
      {
        statementId: "s1",
        kind: "key.revoke",
        issuer: "nimbus",
        registry: null,
        reason: "leaked[2J",
        issuedAt: "2026-10-26T12:00:00Z",
      },
      {
        statementId: "s2",
        kind: "extension.takedown",
        issuer: "registry",
        registry: "community",
        reason: "malware",
        issuedAt: "2026-10-26T13:00:00Z",
      },
      {
        statementId: "s3",
        kind: "key.revoke",
        issuer: "publisher",
        registry: null,
        reason: "rotated away",
        issuedAt: "2026-10-26T14:00:00Z",
      },
    ]);
    expect(lines[0]).toBe(
      "Blocked:   publisher key revoked by Nimbus on 2026-10-26T12:00:00Z: leaked[2J",
    );
    expect(lines[1]).toContain('taken down by the maintainer of registry "community"');
    expect(lines[2]).toContain("by its publisher");
    expect(lines[3]).toContain("nimbus extension approve acme.tool");
  });

  test("formatRunLine", () => {
    expect(formatRunLine({})).toBeNull();
    expect(formatRunLine({ runState: "no_grant", runGrant: null })).toBe("no_grant");
    expect(
      formatRunLine({
        runState: "ready",
        runGrant: { serviceId: "ext_a", approvedAt: 0, modelAccess: false },
      }),
    ).toBe("ready (ext_a, approved 1970-01-01T00:00:00.000Z, model: no)");
    expect(
      formatRunLine({
        runState: "ready",
        runGrant: { serviceId: "ext_a", approvedAt: 0, modelAccess: true },
      }),
    ).toBe("ready (ext_a, approved 1970-01-01T00:00:00.000Z, model: yes)");
    const running = formatRunLine({
      runState: "running",
      runGrant: { serviceId: "ext_a", approvedAt: 0, modelAccess: false },
    });
    expect(running).toBe("running (ext_a, approved 1970-01-01T00:00:00.000Z, model: no)");
    expect(running).not.toContain("not executed");
  });
});

describe("a starter pack in extension list / info", () => {
  test("the Run column shows `pack (no code)` for a pack", () => {
    const formatted = formatExtensionListTable(
      [
        { id: "fx.pack.top", version: "1.0.0", enabled: 1, runState: "pack" },
        { id: "fx.code.a", version: "1.0.0", enabled: 1, runState: "no_grant" },
      ],
      { isTty: false, noColor: true },
    );
    const packLine = formatted.split("\n").find((l) => l.startsWith("fx.pack.top"));
    expect(packLine).toMatch(/\spack \(no code\)\s*$/);
    const codeLine = formatted.split("\n").find((l) => l.startsWith("fx.code.a"));
    expect(codeLine).toMatch(/\sno_grant\s*$/);
  });

  test("the info run line names a pack the same way", () => {
    expect(formatRunLine({ runState: "pack", runGrant: null })).toBe("pack (no code)");
  });
});
