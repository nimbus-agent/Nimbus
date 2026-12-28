// The panic steps' owner-facing results: the identity restore line when ChatOps runs here, the
// clip pairing window, the anchor pair (counted only when this machine governs itself, plan ==
// run), and this machine's OLD identity fingerprint in the run result.
import { describe, expect, test } from "bun:test";
import { fixture, seed } from "../../test/helpers/panic-fixture.ts";
import { PairingWindowController } from "../clips/pairing-window.ts";
import { ensureAnchorKeypair, POLICY_SIGNING_PUBKEY } from "../policy/anchor-keypair.ts";
import { panicAuditFor, runPanic } from "./panic-run.ts";
import { buildPanicSteps, type PanicStepsDeps } from "./panic-steps.ts";

type F = ReturnType<typeof fixture>;

async function run(f: F, deps: PanicStepsDeps = f.deps) {
  const before = await f.inventory();
  const r = await runPanic(buildPanicSteps(deps), panicAuditFor(f.db), () => 5, before);
  return { before, r };
}

describe("identity restore line and the ChatOps restart (stated bound)", () => {
  test("with ChatOps configured, the owner is told to rotate the bot credentials or disable [chatops] BEFORE restarting", async () => {
    const f = fixture();
    await seed(f);
    const { r } = await run(f);
    const text = r.restore.join("\n");
    expect(text).toContain("rotate the ChatOps bot credentials");
    expect(text).toContain("[chatops]");
    expect(text).toMatch(/before you restart the gateway/i);
    expect(text).not.toContain("Restart the gateway: the new identity key");
  });

  test("with no ChatOps configured, the identity line is a plain restart", async () => {
    const f = fixture();
    const { chatops: _c, ...deps } = f.deps;
    const { r } = await run(f, deps);
    const text = r.restore.join("\n");
    expect(text).toContain(
      "Restart the gateway: the new identity key is used from the next start.",
    );
    expect(text).not.toContain("[chatops]");
  });
});

describe("the LAN restore line", () => {
  test("says that the listener stays off only when it really stopped", async () => {
    const stays = "it stays off until this gateway process ends";
    const stopped = fixture();
    await seed(stopped);
    expect((await run(stopped)).r.restore.join("\n")).toContain(stays);

    const stuck = fixture();
    await seed(stuck);
    stuck.lan.fail = true;
    const { r } = await run(stuck);
    expect(r.steps.find((s) => s.step === "lan_stop")).toMatchObject({
      outcome: "failed",
      error: "LAN listener: stop refused",
    });
    expect(r.restore.join("\n")).not.toContain(stays);
  });
});

describe("the clip pairing window (I30)", () => {
  test("a window open when panic runs is shut by http_bearers: a later confirm mints nothing", async () => {
    const f = fixture();
    const pairing = new PairingWindowController({ nowMs: () => 1_000, genCode: () => "123456" });
    pairing.open("clipper", ["clip"]);
    expect(pairing.isOpen()).toBe(true);
    await run(f, { ...f.deps, clipPairing: pairing });
    expect(pairing.isOpen()).toBe(false);
    expect(pairing.confirm("123456")).toBeNull();
  });

  test("cancel() on a shut window is a no-op", () => {
    const pairing = new PairingWindowController({ nowMs: () => 1_000 });
    pairing.cancel();
    expect(pairing.isOpen()).toBe(false);
  });
});

describe("signing_keys: the anchor pair", () => {
  test("this machine governs itself (pin == its own old pubkey): rotated, counted, noted; plan == run", async () => {
    const f = fixture();
    const anchor = await ensureAnchorKeypair(f.vault);
    f.store.pinAnchorPubkey(anchor.pubkeyB64, "manual", 1_000);
    const { before, r } = await run(f);
    expect(before.counts.signing_keys).toBe(1);
    expect(r.steps.find((s) => s.step === "signing_keys")).toEqual({
      step: "signing_keys",
      outcome: "done",
      count: 1,
    });
    expect(r.counts).toEqual(before.counts);
    expect(r.notes).toContain("the policy anchor keypair was rotated");
    expect(r.restore.join("\n")).toContain("nimbus policy freeze");
    expect(await f.vault.get(POLICY_SIGNING_PUBKEY)).not.toBe(anchor.pubkeyB64);
  });

  for (const pin of ["none", "another anchor"] as const) {
    test(`not self-governed (${pin}): the pair still rotates, but nothing_to_do, count 0, no note; plan == run`, async () => {
      const f = fixture();
      const anchor = await ensureAnchorKeypair(f.vault);
      if (pin === "another anchor") {
        f.store.pinAnchorPubkey(Buffer.alloc(32, 7).toString("base64"), "manual", 1_000);
      }
      const { before, r } = await run(f);
      expect(before.counts.signing_keys).toBe(0);
      expect(r.steps.find((s) => s.step === "signing_keys")).toEqual({
        step: "signing_keys",
        outcome: "nothing_to_do",
        count: 0,
      });
      expect(r.counts).toEqual(before.counts);
      expect(r.notes.join("\n")).not.toContain("anchor");
      expect(r.restore.join("\n")).not.toContain("nimbus policy freeze");
      expect(await f.vault.get(POLICY_SIGNING_PUBKEY)).not.toBe(anchor.pubkeyB64);
    });
  }
});

describe("the run result carries this machine's OLD identity fingerprint", () => {
  test("selfFingerprint is the pre-run one, not the rotated key's", async () => {
    const f = fixture();
    await seed(f);
    const { before, r } = await run(f);
    expect(before.selfFingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(r.selfFingerprint).toBe(before.selfFingerprint);
    const after = await f.inventory();
    expect(after.selfFingerprint).not.toBe(before.selfFingerprint);
  });
});
