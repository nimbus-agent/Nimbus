import { describe, expect, test } from "bun:test";
import { fixture, SECRET, seed } from "../../test/helpers/panic-fixture.ts";
import { loadApiTokens } from "../clips/clip-token-store.ts";
import { FEDERATION_IDENTITY_VAULT_KEY } from "../federation/federation-identity.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  IDENTITY_STILL_LIVE_NOTE,
  type PanicAudit,
  type PanicStep,
  runPanic,
} from "./panic-run.ts";
import { buildPanicSteps, type PanicStepsDeps } from "./panic-steps.ts";
import { PANIC_STEP_ORDER, type PanicStepName, type StepResult } from "./panic-types.ts";

async function allVaultValues(vault: NimbusVault): Promise<string[]> {
  const out: string[] = [];
  for (const k of await vault.listKeys()) {
    const v = await vault.get(k);
    if (v !== null && v.length >= 8) out.push(v);
  }
  return out;
}

const stepNames = (r: { steps: { step: PanicStepName }[] }) => r.steps.map((s) => s.step);

function stub(
  name: PanicStepName,
  log: PanicStepName[],
  result: StepResult = { outcome: "done", count: 1 },
): PanicStep {
  return {
    name,
    run: async () => {
      log.push(name);
      return result;
    },
  };
}

const nullAudit: PanicAudit = { append: () => {} };

describe("buildPanicSteps", () => {
  test("builds the eight steps in PANIC_STEP_ORDER", () => {
    const f = fixture();
    expect(buildPanicSteps(f.deps).map((s) => s.name)).toEqual([...PANIC_STEP_ORDER]);
  });
});

describe("runPanic — order and failures", () => {
  test("runs every step in PANIC_STEP_ORDER", async () => {
    const f = fixture();
    const log: PanicStepName[] = [];
    const steps = PANIC_STEP_ORDER.map((n) => stub(n, log));
    const r = await runPanic(steps, nullAudit, () => 1, await f.inventory());
    expect(log).toEqual([...PANIC_STEP_ORDER]);
    expect(stepNames(r)).toEqual([...PANIC_STEP_ORDER]);
    expect(r.anyFailed).toBe(false);
  });

  test("a step list not in PANIC_STEP_ORDER is refused before any step runs", async () => {
    const f = fixture();
    const log: PanicStepName[] = [];
    const steps = [...PANIC_STEP_ORDER].reverse().map((n) => stub(n, log));
    await expect(runPanic(steps, nullAudit, () => 1, await f.inventory())).rejects.toThrow(
      /PANIC_STEP_ORDER/,
    );
    const missing = PANIC_STEP_ORDER.slice(1).map((n) => stub(n, log));
    await expect(runPanic(missing, nullAudit, () => 1, await f.inventory())).rejects.toThrow();
    expect(log).toEqual([]);
  });

  test("a throwing step is failed, later steps still run, anyFailed is set", async () => {
    const f = fixture();
    await seed(f);
    const steps = buildPanicSteps(f.deps).map((s) =>
      s.name === "http_bearers"
        ? {
            name: s.name,
            run: () => Promise.reject(new Error("boom")),
          }
        : s,
    );
    const r = await runPanic(steps, f.audit, () => 5, await f.inventory());
    const bearers = r.steps.find((s) => s.step === "http_bearers");
    expect(bearers).toEqual({ step: "http_bearers", outcome: "failed", count: 0, error: "boom" });
    expect(r.anyFailed).toBe(true);
    // The steps after it ran.
    expect(f.delegations.countUnrevoked()).toBe(0);
    expect(f.grants.activeGrantSummary().count).toBe(0);
    expect(f.index.listLanPeers()).toEqual([]);
    expect(r.steps.find((s) => s.step === "signing_keys")?.outcome).toBe("done");
  });

  test("a step whose audit append throws is failed, but its door is closed", async () => {
    const f = fixture();
    await seed(f);
    const audit: PanicAudit = {
      append: (row) => {
        if (row.actionType === "panic.delegations") throw new Error("disk full");
        f.audit.append(row);
      },
    };
    const r = await runPanic(buildPanicSteps(f.deps), audit, () => 5, await f.inventory());
    const d = r.steps.find((s) => s.step === "delegations");
    expect(d?.outcome).toBe("failed");
    expect(d?.count).toBe(1);
    expect(d?.error).toContain("disk full");
    expect(f.delegations.countUnrevoked()).toBe(0);
    expect(r.anyFailed).toBe(true);
    expect(r.summaryAudited).toBe(true);
  });

  test("a summary append that throws still returns the result, summaryAudited false", async () => {
    const f = fixture();
    await seed(f);
    const audit: PanicAudit = {
      append: (row) => {
        if (row.actionType === "panic.run") throw new Error("database is locked");
        f.audit.append(row);
      },
    };
    const r = await runPanic(buildPanicSteps(f.deps), audit, () => 5, await f.inventory());
    expect(r.summaryAudited).toBe(false);
    expect(r.anyFailed).toBe(true);
    expect(r.steps).toHaveLength(PANIC_STEP_ORDER.length);
    expect(r.rotation.map((e) => e.service)).toEqual(["github"]);
    expect(r.restore.length).toBeGreaterThan(0);
  });

  test("lan_stop failing: identity_key still rotates the Vault key but is failed with the note", async () => {
    const f = fixture();
    await seed(f);
    f.lan.fail = true;
    const before = await f.vault.get(FEDERATION_IDENTITY_VAULT_KEY);
    const r = await runPanic(buildPanicSteps(f.deps), f.audit, () => 5, await f.inventory());
    expect(r.steps.find((s) => s.step === "lan_stop")?.outcome).toBe("failed");
    const id = r.steps.find((s) => s.step === "identity_key");
    expect(id?.outcome).toBe("failed");
    expect(id?.error).toBe(IDENTITY_STILL_LIVE_NOTE);
    expect(IDENTITY_STILL_LIVE_NOTE).toBe("the old key is still live in memory: stop the gateway");
    expect(r.notes).toContain(IDENTITY_STILL_LIVE_NOTE);
    expect(await f.vault.get(FEDERATION_IDENTITY_VAULT_KEY)).not.toBe(before);
    // The latch is tripped even though the stop failed.
    expect(f.latch.tripped).toBe(true);
  });
});

describe("runPanic — audit rows", () => {
  test("one row per step plus panic.run, one run id, no Vault value anywhere", async () => {
    const f = fixture();
    await seed(f);
    const secretsBefore = await allVaultValues(f.vault);
    const r = await runPanic(buildPanicSteps(f.deps), f.audit, () => 5, await f.inventory());
    const rows = f.rows();
    expect(rows.map((x) => x.action_type)).toEqual([
      ...PANIC_STEP_ORDER.map((n) => `panic.${n}`),
      "panic.run",
    ]);
    for (const row of rows) {
      const json = JSON.parse(row.action_json) as { runId: string };
      expect(json.runId).toBe(r.runId);
    }
    for (const row of rows.slice(0, -1)) {
      expect(Object.keys(JSON.parse(row.action_json) as object).sort()).toEqual([
        "count",
        "outcome",
        "runId",
        "step",
      ]);
    }
    const secrets = [...secretsBefore, ...(await allVaultValues(f.vault))];
    const surfaces = [JSON.stringify(r), ...rows.map((x) => x.action_json)];
    for (const s of surfaces) {
      expect(s).not.toContain(SECRET);
      for (const v of secrets) expect(s).not.toContain(v);
    }
  });
});

describe("runPanic — the real steps", () => {
  test("closes every door; run counts equal the inventory key for key", async () => {
    const f = fixture();
    await seed(f);
    const inv = await f.inventory();
    const r = await runPanic(buildPanicSteps(f.deps), f.audit, () => 5, inv);
    expect(r.anyFailed).toBe(false);
    expect(r.counts).toEqual(inv.counts);
    for (const s of r.steps) expect(s.count).toBe(inv.counts[s.step]);
    expect(r.peers).toEqual(inv.peers);
    expect(r.rotation).toEqual(inv.rotation);
    expect(f.latch.tripped).toBe(true);
    expect(f.lan.running).toBe(false);
    expect(f.chatops.running).toBe(false);
    expect(f.discoveryStops()).toBe(1);
    expect(await f.vault.get("http_api.deployment_token")).toBeNull();
    expect(await f.vault.get("identity.scim.bearer")).toBeNull();
    expect(await loadApiTokens(f.vault)).toEqual({});
    expect(await f.vault.get("github.pat")).not.toBeNull(); // listed, never deleted
    expect(r.shareOldFingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(r.notes.join("\n")).toContain(r.shareOldFingerprint ?? "-");
  });

  test("restore names what was done, and only that", async () => {
    const f = fixture();
    await seed(f);
    const full = await runPanic(buildPanicSteps(f.deps), f.audit, () => 5, await f.inventory());
    const text = full.restore.join("\n");
    expect(text).toContain("http_api.deployment_token");
    expect(text).toContain("nimbus clip pair");
    expect(text).toContain("nimbus scim set-token");
    expect(text).toContain("ChatOps");
    expect(text).toContain("generated tool");
    expect(text).toMatch(/re-pair/i);
    expect(text).toContain("rotation list");
    expect(text).not.toMatch(/re-pin/i);

    const empty = fixture();
    const bare = await runPanic(
      buildPanicSteps(empty.deps),
      empty.audit,
      () => 5,
      await empty.inventory(),
    );
    const bareText = bare.restore.join("\n");
    expect(bareText).not.toContain("http_api.deployment_token");
    expect(bareText).not.toContain("nimbus clip pair");
    expect(bareText).not.toMatch(/re-pair/i);
    expect(bareText).not.toContain("rotation list");
    expect(bareText).toMatch(/restart the gateway/i);
  });

  test("no LAN server, discovery or ChatOps configured: those steps are nothing_to_do", async () => {
    const f = fixture();
    const { lan: _lan, chatops: _chatops, discovery: _discovery, ...rest } = f.deps;
    const deps: PanicStepsDeps = rest;
    const r = await runPanic(buildPanicSteps(deps), f.audit, () => 5, await f.inventory());
    for (const step of ["lan_stop", "chatops_stop"] as const) {
      expect(r.steps.find((s) => s.step === step)).toEqual({
        step,
        outcome: "nothing_to_do",
        count: 0,
      });
    }
    expect(f.latch.tripped).toBe(true);
  });

  test("a second run is nothing_to_do except the key rotations, and never throws", async () => {
    const f = fixture();
    await seed(f);
    await runPanic(buildPanicSteps(f.deps), f.audit, () => 5, await f.inventory());
    const deleted: string[] = [];
    const vaultDelete = f.vault.delete;
    f.vault.delete = async (k) => {
      deleted.push(k);
      await vaultDelete(k);
    };
    const inv = await f.inventory();
    const r = await runPanic(buildPanicSteps(f.deps), f.audit, () => 6, inv);
    for (const step of [
      "lan_stop",
      "http_bearers",
      "delegations",
      "federation_grants",
      "lan_pairings",
    ] as const) {
      expect(r.steps.find((s) => s.step === step)?.outcome, step).toBe("nothing_to_do");
    }
    // ChatOps is stopped already; only its salt rotates again (a key rotation).
    expect(r.steps.find((s) => s.step === "chatops_stop")?.count).toBe(0);
    expect(r.steps.find((s) => s.step === "identity_key")?.outcome).toBe("done");
    expect(r.steps.find((s) => s.step === "signing_keys")?.outcome).toBe("done");
    expect(r.anyFailed).toBe(false);
    expect(r.counts).toEqual(inv.counts);
    expect(deleted).toEqual([]);
  });

  test("an empty machine: never a failed delete of an absent key", async () => {
    const f = fixture();
    const deleted: string[] = [];
    const vaultDelete = f.vault.delete;
    f.vault.delete = async (k) => {
      deleted.push(k);
      await vaultDelete(k);
    };
    const inv = await f.inventory();
    const r = await runPanic(buildPanicSteps(f.deps), f.audit, () => 5, inv);
    expect(r.anyFailed).toBe(false);
    expect(r.counts).toEqual(inv.counts);
    for (const step of [
      "lan_stop",
      "chatops_stop",
      "http_bearers",
      "delegations",
      "federation_grants",
      "lan_pairings",
    ] as const) {
      expect(r.steps.find((s) => s.step === step)?.outcome, step).toBe("nothing_to_do");
    }
    expect(deleted).toEqual([]);
  });

  test("an unparsable clip-token store: 0 in plan and run, no throw, nothing deleted", async () => {
    const f = fixture();
    await f.vault.set("http_api.web_clipper_tokens", "{not json");
    const deleted: string[] = [];
    const vaultDelete = f.vault.delete;
    f.vault.delete = async (k) => {
      deleted.push(k);
      await vaultDelete(k);
    };
    const inv = await f.inventory();
    expect(inv.counts.http_bearers).toBe(0);
    const r = await runPanic(buildPanicSteps(f.deps), f.audit, () => 5, inv);
    expect(r.steps.find((s) => s.step === "http_bearers")).toEqual({
      step: "http_bearers",
      outcome: "nothing_to_do",
      count: 0,
    });
    expect(r.counts.http_bearers).toBe(inv.counts.http_bearers);
    expect(deleted).toEqual([]);
  });

  test("a failing bearer delete is failed and the other bearers are still deleted", async () => {
    const f = fixture();
    await seed(f);
    const vaultDelete = f.vault.delete;
    f.vault.delete = async (k) => {
      if (k === "identity.scim.bearer") throw new Error("keychain locked");
      await vaultDelete(k);
    };
    const r = await runPanic(buildPanicSteps(f.deps), f.audit, () => 5, await f.inventory());
    const b = r.steps.find((s) => s.step === "http_bearers");
    expect(b?.outcome).toBe("failed");
    expect(b?.error).toContain("keychain locked");
    expect(b?.count).toBe(3);
    expect(await f.vault.get("http_api.deployment_token")).toBeNull();
    expect(await loadApiTokens(f.vault)).toEqual({});
  });
});
