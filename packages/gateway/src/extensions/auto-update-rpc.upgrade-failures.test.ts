import { beforeEach, describe, expect, it } from "bun:test";
import { _resetAutoUpdateMutexForTests, dispatchAutoUpdateRpc } from "./auto-update-rpc.ts";
import { baseDeps } from "./testing/auto-update-rpc.test-helpers.ts";

beforeEach(() => {
  _resetAutoUpdateMutexForTests();
});

describe("dispatchAutoUpdateRpc extension.update", () => {
  it("update_in_flight when mutex held", async () => {
    const deps = baseDeps();
    let release: () => void = () => {};
    deps.performUpgrade = async () => {
      await new Promise<void>((res) => {
        release = res;
      });
      return { orphanedDependencies: [] };
    };
    const first = dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    );
    await new Promise((r) => setTimeout(r, 0));
    const second = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(second).toEqual({ applied: false, reason: "update_in_flight" });
    release();
    await first;
  });

  it("returns the failure phase and audits it when performUpgrade throws", async () => {
    const deps = baseDeps();
    const audits: Array<{ type: string; payload: Record<string, unknown> }> = [];
    deps.appendAudit = async (type, payload) => {
      audits.push({ type, payload });
    };
    deps.performUpgrade = async () => {
      throw new Error("sha256_mismatch");
    };
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(res).toEqual({ applied: false, reason: "sha256_mismatch" });
    expect(audits[0]?.type).toBe("extension.autoUpdate.failed");
    expect(audits[0]?.payload["phase"]).toBe("sha256_mismatch");
  });

  // lines 87-88: getInstalledVersion returns null → cache_miss
  it("returns cache_miss when getInstalledVersion returns null", async () => {
    const deps = baseDeps();
    deps.getInstalledVersion = async () => null;
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(res).toEqual({ applied: false, reason: "cache_miss" });
  });

  // lines 66-68: id or toVersion empty string → cache_miss
  it("returns cache_miss when id is missing from params", async () => {
    const deps = baseDeps();
    const res = (await dispatchAutoUpdateRpc("extension.update", { toVersion: "1.1.0" }, deps)) as {
      applied: boolean;
      reason?: string;
    };
    expect(res).toEqual({ applied: false, reason: "cache_miss" });
  });

  it("returns cache_miss when toVersion is missing from params", async () => {
    const deps = baseDeps();
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(res).toEqual({ applied: false, reason: "cache_miss" });
  });

  // lines 139-151: performDowngrade throws Error → extension.downgrade.failed audit
  it("returns the failure phase and audits extension.downgrade.failed when performDowngrade throws an Error", async () => {
    const deps = baseDeps();
    deps.getInstalledVersion = async () => "1.1.0";
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, toVersion: "1.0.0", fromVersion: "1.1.0" });
    deps.hasPrevVersion = async () => true;
    const audits: Array<{ type: string; payload: Record<string, unknown> }> = [];
    deps.appendAudit = async (type, payload) => {
      audits.push({ type, payload });
    };
    deps.performDowngrade = async () => {
      throw new Error("swap_failed during rollback");
    };
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.0.0" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(res).toEqual({ applied: false, reason: "swap_failed" });
    expect(audits[0]?.type).toBe("extension.downgrade.failed");
    expect(audits[0]?.payload["phase"]).toBe("swap_failed");
    expect(audits[0]?.payload["id"]).toBe("com.example.a");
  });

  it.each([
    ["an update", "1.1.0", "extension.autoUpdate.failed"],
    ["a downgrade", "1.0.0", "extension.downgrade.failed"],
  ])(
    "%s whose rollback failed is warned and shown to the owner as detail",
    async (_what, toVersion, auditType) => {
      const deps = baseDeps();
      if (toVersion === "1.0.0") {
        deps.getInstalledVersion = async () => "1.1.0";
        const cur = deps.cache.get("com.example.a")!;
        deps.cache.upsert({ ...cur, toVersion: "1.0.0", fromVersion: "1.1.0" });
        deps.hasPrevVersion = async () => true;
      }
      const audits: Array<{ type: string; payload: Record<string, unknown> }> = [];
      deps.appendAudit = async (type, payload) => {
        audits.push({ type, payload });
      };
      const warned: unknown[][] = [];
      deps.logger = { warn: (...args: unknown[]) => void warned.push(args) };
      const failed = () =>
        Object.assign(new Error("swap_failed: rename EBUSY"), {
          rollbackFailures: [
            {
              step: "removeDirectory",
              id: "acme.dep",
              dir: `/x/${String.fromCodePoint(0x202e)}acme.dep`,
              error: new Error("EBUSY"),
            },
          ],
        });
      deps.performUpgrade = async () => {
        throw failed();
      };
      deps.performDowngrade = async () => {
        throw failed();
      };
      const res = await dispatchAutoUpdateRpc(
        "extension.update",
        { id: "com.example.a", toVersion },
        deps,
      );
      expect(res).toEqual({
        applied: false,
        reason: "swap_failed",
        detail: "rollback incomplete: /x/acme.dep",
      });
      expect(audits[0]?.type).toBe(auditType);
      expect(audits[0]?.payload["message"]).toBe(
        "swap_failed: rename EBUSY (rollback incomplete: /x/acme.dep)",
      );
      expect(warned).toHaveLength(1);
      expect(warned[0]?.[0]).toMatchObject({ installing: "com.example.a" });
    },
  );

  it("a failure whose rollback completed carries no detail and warns nothing", async () => {
    const deps = baseDeps();
    const warned: unknown[][] = [];
    deps.logger = { warn: (...args: unknown[]) => void warned.push(args) };
    deps.performUpgrade = async () => {
      throw new Error("swap_failed: rename EBUSY");
    };
    const res = await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    );
    expect(res).toEqual({ applied: false, reason: "swap_failed" });
    expect(warned).toHaveLength(0);
  });

  // line 140 non-Error throw: throw a non-Error value → phase = "internal_error"
  it("returns internal_error and uses phase=internal_error when performUpgrade throws a non-Error value", async () => {
    const deps = baseDeps();
    const audits: Array<{ type: string; payload: Record<string, unknown> }> = [];
    deps.appendAudit = async (type, payload) => {
      audits.push({ type, payload });
    };
    deps.performUpgrade = async () => {
      const bad: unknown = "boom string, not an Error";
      throw bad;
    };
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(res).toEqual({ applied: false, reason: "internal_error" });
    expect(audits[0]?.type).toBe("extension.autoUpdate.failed");
    expect(audits[0]?.payload["phase"]).toBe("internal_error");
    expect(audits[0]?.payload["message"]).toBe("boom string, not an Error");
  });

  // lines 222-229 extractPhase: one row per branch, keyed off a keyword in the Error message —
  // plus the fall-through row whose message matches no known keyword.
  it.each([
    ["package_hash_mismatch: entry", "package_hash_mismatch"],
    ["package_hash_unreadable: manifest missing", "package_hash_unreadable"],
    ["signature_failed verification", "signature_failed"],
    ["swap_failed on disk", "swap_failed"],
    ["downgrade_unavailable", "downgrade_unavailable"],
    ["download timeout exceeded", "download_failed"],
    ["extract tarball failed", "extract_failed"],
    ["something completely unexpected", "internal_error"],
  ])("an error reading '%s' records phase=%s", async (message, phase) => {
    const deps = baseDeps();
    const audits: Array<{ type: string; payload: Record<string, unknown> }> = [];
    deps.appendAudit = async (type, payload) => {
      audits.push({ type, payload });
    };
    deps.performUpgrade = async () => {
      throw new Error(message);
    };
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { reason?: string };
    expect(audits[0]?.payload["phase"]).toBe(phase);
    // The owner is told the same phase the audit row records.
    expect(res.reason).toBe(phase);
  });

  // Happy path audit: upgrade applied emits extension.autoUpdate.applied
  it("appends extension.autoUpdate.applied audit on successful upgrade", async () => {
    const deps = baseDeps();
    const audits: Array<{ type: string; payload: Record<string, unknown> }> = [];
    deps.appendAudit = async (type, payload) => {
      audits.push({ type, payload });
    };
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { applied: boolean; jobId?: string };
    expect(res.applied).toBe(true);
    expect(res.jobId).toBeDefined();
    expect(audits[0]?.type).toBe("extension.autoUpdate.applied");
    expect(audits[0]?.payload["id"]).toBe("com.example.a");
    expect(audits[0]?.payload["channel"]).toBe("stable");
  });

  // Happy path audit: downgrade applied emits extension.downgrade.applied
  it("appends extension.downgrade.applied audit on successful downgrade", async () => {
    const deps = baseDeps();
    deps.getInstalledVersion = async () => "1.1.0";
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, toVersion: "1.0.0", fromVersion: "1.1.0" });
    deps.hasPrevVersion = async () => true;
    const audits: Array<{ type: string; payload: Record<string, unknown> }> = [];
    deps.appendAudit = async (type, payload) => {
      audits.push({ type, payload });
    };
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.0.0" },
      deps,
    )) as { applied: boolean; jobId?: string };
    expect(res.applied).toBe(true);
    expect(audits[0]?.type).toBe("extension.downgrade.applied");
    expect(audits[0]?.payload["id"]).toBe("com.example.a");
    expect(audits[0]?.payload["toVersion"]).toBe("1.0.0");
  });
});
