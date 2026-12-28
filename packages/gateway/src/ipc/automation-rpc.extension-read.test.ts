import { afterEach, describe, expect, test } from "bun:test";
import pino from "pino";
import {
  cleanupExtensionTestDirs,
  setupFreshExtensionDb,
  stageSignedExtensionOnDisk,
} from "../../test/fixtures/extension.ts";
import { setInstalledAsDependency } from "../automation/extension-store.ts";
import { recordInstall } from "../extensions/dependency-store.ts";
import { signatureDisabledRegistry } from "../extensions/hard-disable.ts";
import { setExtensionSource } from "../extensions/registry/registry-store.ts";
import { verifyExtensionsBestEffort } from "../extensions/verify-extensions.ts";
import { generateEd25519Keypair } from "../extensions/verify-signature.ts";
import { MockVault } from "../vault/mock.ts";
import { AutomationRpcError, dispatchAutomationRpc } from "./automation-rpc.ts";
import { seedExtensionRow } from "./testing/automation-rpc.test-helpers.ts";
import { seededDb } from "./testing/index-db.test-helpers.ts";

describe("extension.list", () => {
  test("returns empty list with no extensions installed", async () => {
    const db = seededDb();
    const out = await dispatchAutomationRpc({ method: "extension.list", params: {}, db });
    expect(out.kind).toBe("hit");
    if (out.kind !== "hit") return;
    expect((out.value as { extensions: unknown[] }).extensions).toEqual([]);
  });

  test("returns rows ordered by id", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.b", "/p/b");
    seedExtensionRow(db, "com.example.a", "/p/a");
    const out = await dispatchAutomationRpc({ method: "extension.list", params: {}, db });
    expect(out.kind).toBe("hit");
    const value = (out as { value: { extensions: Array<{ id: string }> } }).value;
    expect(value.extensions.map((e) => e.id)).toEqual(["com.example.a", "com.example.b"]);
  });

  test("flags a dependency-installed row no edge names as orphaned, and only that one", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.pack", "/p/pack");
    seedExtensionRow(db, "com.example.named", "/p/named");
    seedExtensionRow(db, "com.example.left", "/p/left");
    setInstalledAsDependency(db, "com.example.named", true);
    setInstalledAsDependency(db, "com.example.left", true);
    recordInstall(
      db,
      "com.example.pack",
      "1.0.0",
      [{ id: "com.example.named", range: "^1.0.0", resolvedVersion: "1.0.0", registry: null }],
      1,
    );
    const out = await dispatchAutomationRpc({ method: "extension.list", params: {}, db });
    const value = (out as { value: { extensions: Array<{ id: string; orphaned?: true }> } }).value;
    expect(value.extensions.filter((e) => e.orphaned === true).map((e) => e.id)).toEqual([
      "com.example.left",
    ]);
  });

  test("filter=needs-reinstall returns only pre-T2 disabled extensions", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.a", "/p/a");
    const out = await dispatchAutomationRpc({
      method: "extension.list",
      params: { filter: "needs-reinstall" },
      db,
    });
    expect(out.kind).toBe("hit");
    expect((out as { value: { extensions: unknown[] } }).value.extensions).toEqual([]);
  });

  test("filter=needs_reinstall alias is supported", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.a", "/p/a");
    const out = await dispatchAutomationRpc({
      method: "extension.list",
      params: { filter: "needs_reinstall" },
      db,
    });
    expect(out.kind).toBe("hit");
    expect((out as { value: { extensions: unknown[] } }).value.extensions).toEqual([]);
  });

  test("non-string filter is ignored (returns all)", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.a", "/p/a");
    const out = await dispatchAutomationRpc({
      method: "extension.list",
      params: { filter: 7 },
      db,
    });
    expect(out.kind).toBe("hit");
    expect((out as { value: { extensions: Array<{ id: string }> } }).value.extensions).toHaveLength(
      1,
    );
  });
});

describe("extension.list — signature-disabled reason (I16)", () => {
  // The registry that records WHY an extension was hard-disabled at startup has existed since
  // T2 PR 2 and, until 2026-09-10, had exactly one production reader — a COUNT, in diag.snapshot.
  // A user running `nimbus extension list` saw an ordinary `enabled = 0` row and could not tell a
  // failed Ed25519 verification from an extension they had disabled themselves. These tests are
  // the gateway half of closing that: the per-extension reason has to leave the process.
  afterEach(() => signatureDisabledRegistry.reset());

  test("a signature-disabled row carries its reason and a signature_disabled flag", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.sig", "/p/sig");
    signatureDisabledRegistry.mark("com.example.sig", "publisher_key_missing");
    const out = await dispatchAutomationRpc({ method: "extension.list", params: {}, db });
    expect(out.kind).toBe("hit");
    const rows = (
      out as {
        value: {
          extensions: Array<{
            id: string;
            signature_disabled?: boolean;
            disabled_reason?: string;
            needs_reinstall?: boolean;
          }>;
        };
      }
    ).value.extensions;
    expect(rows[0]?.signature_disabled).toBe(true);
    expect(rows[0]?.disabled_reason).toBe("publisher_key_missing");
    // needs_reinstall is the PRE-T2 flag and drives `--filter needs-reinstall`. A signature
    // failure must not set it: the two states have different remedies, and widening the filter
    // silently would change what that flag has always meant.
    expect(rows[0]?.needs_reinstall).toBeUndefined();
  });

  test("a row that is merely disabled carries no reason at all", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.off", "/p/off");
    const out = await dispatchAutomationRpc({ method: "extension.list", params: {}, db });
    const rows = (
      out as {
        value: { extensions: Array<{ signature_disabled?: boolean; disabled_reason?: string }> };
      }
    ).value.extensions;
    expect(rows[0]?.signature_disabled).toBeUndefined();
    expect(rows[0]?.disabled_reason).toBeUndefined();
  });

  test("filter=needs-reinstall does not pick up signature-disabled rows", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.sig", "/p/sig");
    signatureDisabledRegistry.mark("com.example.sig", "signature_failed");
    const out = await dispatchAutomationRpc({
      method: "extension.list",
      params: { filter: "needs-reinstall" },
      db,
    });
    expect((out as { value: { extensions: unknown[] } }).value.extensions).toEqual([]);
  });
});

describe("extension.list — the reason survives a REAL verification failure (I16)", () => {
  // The three tests above mark the registry by hand, which proves the RPC reads it but not that
  // the value it reads is the one the production pass writes. This one runs the real startup
  // signature pass over a real signed extension with no cached publisher key, then asks
  // `extension.list` — so the string in the CLI's output is the string `verify-extensions.ts`
  // produced, not one this test invented.
  afterEach(() => signatureDisabledRegistry.reset());

  test("a genuinely signature-disabled extension reaches extension.list with its reason", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    try {
      const vault = new MockVault();
      const { privkey, pubkey } = generateEd25519Keypair();
      await stageSignedExtensionOnDisk({
        db,
        extensionsDir,
        publisherId: "test-pub",
        pubkey,
        privkey,
      });
      await verifyExtensionsBestEffort(db, pino({ level: "silent" }), undefined, { vault });

      const out = await dispatchAutomationRpc({ method: "extension.list", params: {}, db });
      const rows = (
        out as {
          value: {
            extensions: Array<{
              id: string;
              enabled: number;
              signature_disabled?: boolean;
              disabled_reason?: string;
            }>;
          };
        }
      ).value.extensions;
      const row = rows.find((r) => r.id === "ext-test-pub");
      // Both halves matter: without `enabled === 0` the extension was never disabled, and without
      // the reason the user is back to an unexplained `enabled = 0` row.
      expect(row?.enabled).toBe(0);
      expect(row?.signature_disabled).toBe(true);
      expect(row?.disabled_reason).toBe("publisher_key_missing");
    } finally {
      cleanupExtensionTestDirs();
    }
  });
});

describe("extension.info — signature-disabled reason (I16)", () => {
  afterEach(() => signatureDisabledRegistry.reset());

  test("returns the reason plus a remediation message", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.sig", "/p/sig");
    signatureDisabledRegistry.mark("com.example.sig", "signature_failed");
    const out = await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "com.example.sig" },
      db,
    });
    expect(out.kind).toBe("hit");
    const v = (
      out as {
        value: {
          extension: { signature_disabled?: boolean; disabled_reason?: string };
          message?: string;
        };
      }
    ).value;
    expect(v.extension.signature_disabled).toBe(true);
    expect(v.extension.disabled_reason).toBe("signature_failed");
    expect(v.message).toContain("signature_failed");
    expect(v.message).toContain("com.example.sig");
  });

  test("still carries prevVersion and cachedUpdate, which the normal path exposes", async () => {
    // Caught in review on #1480: the signature branch was an EARLY RETURN placed above the
    // prevVersion probe and the auto-update cache read, so adding a reason silently dropped two
    // fields that `extension.info --json` had always carried for these rows. Surfacing a reason
    // must WIDEN the response, never narrow it.
    const db = seededDb();
    seedExtensionRow(db, "com.example.sig", "/p/sig");
    signatureDisabledRegistry.mark("com.example.sig", "publisher_key_mismatch");
    const out = await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "com.example.sig" },
      db,
    });
    const ext = (out as { value: { extension: Record<string, unknown> } }).value.extension;
    // Presence, not truthiness: both are legitimately null here (no _prev/ dir, no auto-update
    // cache wired), and `toBeNull()` would pass just as happily on a key that is missing entirely.
    expect(Object.hasOwn(ext, "prevVersion")).toBe(true);
    expect(Object.hasOwn(ext, "cachedUpdate")).toBe(true);
  });

  test("the remediation follows the row's install source", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.local", "/p/local");
    seedExtensionRow(db, "com.example.reg", "/p/reg");
    setExtensionSource(db, "com.example.reg", {
      registry: "main",
      rootFingerprint: "FP",
      channel: "stable",
    });
    signatureDisabledRegistry.mark("com.example.local", "publisher_key_missing");
    signatureDisabledRegistry.mark("com.example.reg", "publisher_key_missing");
    const messageFor = async (id: string): Promise<string | undefined> => {
      const out = await dispatchAutomationRpc({ method: "extension.info", params: { id }, db });
      return (out as { value: { message?: string } }).value.message;
    };
    const local = await messageFor("com.example.local");
    expect(local).toContain("nimbus extension remove com.example.local");
    expect(local).toContain("nimbus extension install <path> --publisher-key <path>");
    const reg = await messageFor("com.example.reg");
    expect(reg).toContain("nimbus extension remove com.example.reg");
    expect(reg).toContain("nimbus extension install com.example.reg --registry main");
    expect(reg).not.toContain("--publisher-key");
  });

  test("an unaffected extension gets no message", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.ok", "/p/ok");
    const out = await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "com.example.ok" },
      db,
    });
    const v = (out as { value: { message?: string } }).value;
    expect(v.message).toBeUndefined();
  });
});

describe("extension.info", () => {
  test("returns the extension row when found", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.a", "/p/a");
    const out = await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "com.example.a" },
      db,
    });
    expect(out.kind).toBe("hit");
    const v = (out as { value: { extension: { id: string } } }).value;
    expect(v.extension.id).toBe("com.example.a");
  });

  test("a local install states its own evidence; a registry-sourced one points at its registry", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.local", "/p/local");
    seedExtensionRow(db, "com.example.reg", "/p/reg");
    setExtensionSource(db, "com.example.reg", {
      registry: "main\nforged",
      rootFingerprint: "f".repeat(32),
      channel: "stable",
    });
    const info = async (id: string) =>
      (
        (await dispatchAutomationRpc({ method: "extension.info", params: { id }, db })) as {
          value: { extension: Record<string, unknown> };
        }
      ).value.extension;
    const local = (await info("com.example.local")) as {
      evidence: {
        baseline: { text: string };
        tested: { text: string };
        history: { text: string };
        checked: { text: string };
      };
    };
    expect(local.evidence.baseline.text).toBe("not run (from a local folder)");
    expect(local.evidence.tested.text).toBe("not evaluated (from a local folder)");
    expect(local.evidence.history.text).toBe("none (from a local folder)");
    expect(local.evidence.checked.text).toBe("no checks published (from a local folder)");
    expect(local).not.toHaveProperty("evidenceIn");
    const reg = await info("com.example.reg");
    expect(String(reg["evidenceIn"])).toStartWith("main");
    expect(String(reg["evidenceIn"])).not.toContain("\n");
    expect(reg).not.toHaveProperty("evidence");
  });

  test("throws AutomationRpcError when extension missing", async () => {
    const db = seededDb();
    await expect(
      dispatchAutomationRpc({
        method: "extension.info",
        params: { id: "does.not.exist" },
        db,
      }),
    ).rejects.toThrow(/not found/i);
  });

  test("rejects missing id param", async () => {
    const db = seededDb();
    await expect(
      dispatchAutomationRpc({ method: "extension.info", params: {}, db }),
    ).rejects.toThrow(AutomationRpcError);
  });

  test("returns forwardDeps + reverseDeps from extension_dependency table", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.shared.A", "/p/a");
    seedExtensionRow(db, "com.example.B", "/p/b");
    recordInstall(
      db,
      "com.example.B",
      "1.0.0",
      [{ id: "com.shared.A", range: "^1.0.0", resolvedVersion: "1.5.0", registry: null }],
      Date.now(),
    );

    const outA = await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "com.shared.A" },
      db,
    });
    expect(outA.kind).toBe("hit");
    if (outA.kind !== "hit") return;
    const extA = (
      outA as {
        value: {
          extension: {
            id: string;
            forwardDeps: Array<{ id: string; range: string }>;
            reverseDeps: Array<{ extensionId: string; range: string }>;
          };
        };
      }
    ).value.extension;
    expect(extA.forwardDeps).toEqual([]);
    expect(extA.reverseDeps).toEqual([{ extensionId: "com.example.B", range: "^1.0.0" }]);

    const outB = await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "com.example.B" },
      db,
    });
    expect(outB.kind).toBe("hit");
    if (outB.kind !== "hit") return;
    const extB = (
      outB as {
        value: {
          extension: {
            id: string;
            forwardDeps: Array<{ id: string; range: string; registry: string | null }>;
            reverseDeps: Array<{ extensionId: string; range: string }>;
          };
        };
      }
    ).value.extension;
    expect(extB.forwardDeps).toEqual([{ id: "com.shared.A", range: "^1.0.0", registry: null }]);
    expect(extB.reverseDeps).toEqual([]);
  });
});
