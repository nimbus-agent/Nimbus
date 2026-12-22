import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { writeToolCredential } from "../toolgen/toolgen-credentials.ts";
import { getSavedTool } from "../toolgen/toolgen-saved-repo.ts";
import { savedToolDir } from "../toolgen/toolgen-saved-store.ts";
import {
  ERR_TOOLGEN_TOOL_ID_INVALID,
  ERR_TOOLGEN_TOOL_ID_RESERVED,
  ToolgenError,
} from "../toolgen/toolgen-types.ts";
import {
  insertGeneratedToolRow,
  invalidParams,
  makeEnvelope,
  makeSavedEnvelope,
  setupToolgenRpcTests,
  type TestCtx,
} from "./testing/toolgen-rpc.test-helpers.ts";
import { dispatchToolgenRpc } from "./toolgen-rpc.ts";

const { makeCtx } = setupToolgenRpcTests();

describe("toolgen RPC", () => {
  test("toolgen.revoke drops THREE things: the live registry entry, the on-disk script, and the Vault credential", async () => {
    const ctx = makeCtx();
    let closed = false;
    ctx.gateDeps.registry.register(makeEnvelope("tg_a", "s1"), async () => {
      closed = true;
    });
    const out = await dispatchToolgenRpc("toolgen.revoke", { toolId: "tg_a" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toEqual({ revoked: true, savedRemoved: false });
    expect(closed).toBe(true);
    expect(ctx.gateDeps.registry.get("tg_a")).toBeUndefined();
    // The failure worth catching: a drain that clears the registry but leaves the script behind
    // looks identical to success unless this call is independently asserted.
    expect(ctx.removeScriptCalls).toEqual(["tg_a"]);
    expect(ctx.revokeCredentialsForToolCalls).toEqual(["tg_a"]);
  });

  // This is the defect Task 5 exists to close. `toolgen.revoke` used to drop only the live child
  // and the on-disk script -- the Vault binding outlived both, keyed to a toolId nothing would
  // ever call again. Reverting the `revokeCredentialsForTool` call in `toolgen-rpc.ts`'s handler
  // reproduces the failure this test proves is fixed.
  test("toolgen.revoke deletes the Vault credential, not just the child and the script", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.register(makeEnvelope("t1", "s1"), async () => {});
    await writeToolCredential(ctx.vault, "t1", "api.example.com", {
      type: "bearer",
      token: "s3cret",
    });
    expect(await ctx.vault.get("toolgen.t1.api_pexample_pcom")).not.toBeNull();

    const out = await dispatchToolgenRpc("toolgen.revoke", { toolId: "t1" }, ctx);

    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toEqual({ revoked: true, savedRemoved: false });
    expect(await ctx.vault.get("toolgen.t1.api_pexample_pcom")).toBeNull();
  });

  // The prefix-based delete (not a host-list delete resolved from the registry envelope) is what
  // makes this pass: a credential for a host no longer in the tool's CURRENT envelope is still
  // deleted, because it shares the tool's `toolgen.<toolId>.` prefix regardless of what the
  // envelope says today.
  test("toolgen.revoke also deletes a credential for a host outside the tool's current envelope", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.register(makeEnvelope("t1", "s1"), async () => {});
    await writeToolCredential(ctx.vault, "t1", "stale.example.com", {
      type: "bearer",
      token: "old",
    });

    await dispatchToolgenRpc("toolgen.revoke", { toolId: "t1" }, ctx);

    expect(await ctx.vault.get("toolgen.t1.stale_pexample_pcom")).toBeNull();
  });

  test("toolgen.revoke on an unknown toolId still calls removeScript (idempotent, no probe-first)", async () => {
    const ctx = makeCtx();
    const out = await dispatchToolgenRpc("toolgen.revoke", { toolId: "tg_ghost" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toEqual({ revoked: true, savedRemoved: false });
    expect(ctx.removeScriptCalls).toEqual(["tg_ghost"]);
    expect(ctx.revokeCredentialsForToolCalls).toEqual(["tg_ghost"]);
    // The saved drop is attempted unconditionally too -- probing first would make a saved tool
    // that failed verification (and is therefore absent from the registry) unrevokable.
    expect(ctx.removeSavedDirCalls).toEqual(["tg_ghost"]);
  });

  // The withdrawal path for this codebase's FIRST standing approval. The save prompt tells the
  // owner the tool runs unattended in every future session "until you `nimbus tool revoke` it";
  // before this, revoke touched only the ephemeral halves and the tool came back at the next boot.
  // End-to-end proof over a real database, a real `saved/` directory and a real second boot lives
  // in `test/integration/toolgen/toolgen-revoke-withdraws-standing-approval.test.ts`.
  test("toolgen.revoke drops the generated_tool ROW and evicts the registry's saved entry", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.registerSaved(makeSavedEnvelope("tg_saved"));
    insertGeneratedToolRow(ctx.gateDeps.db, "tg_saved");

    const out = await dispatchToolgenRpc("toolgen.revoke", { toolId: "tg_saved" }, ctx);

    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toEqual({ revoked: true, savedRemoved: true });
    expect(getSavedTool(ctx.gateDeps.db, "tg_saved")).toBeNull();
    expect(ctx.gateDeps.registry.savedTools()).toEqual([]);
    // Model visibility is gone THIS session, not merely after a restart.
    expect(ctx.gateDeps.registry.forSession("s1")).toEqual([]);
    expect(ctx.removeSavedDirCalls).toEqual(["tg_saved"]);
  });

  test("toolgen.revoke deletes the saved DIRECTORY from disk, not just the row", async () => {
    const ctx = makeCtx();
    insertGeneratedToolRow(ctx.gateDeps.db, "tg_dir");
    // A real directory, removed by the real `removeSavedTool` the ctx is wired to -- a call
    // counter alone would pass while the files survived.
    await Bun.write(join(savedToolDir(ctx.configDir, "tg_dir"), "artifact.json"), "{}");
    expect(
      await Bun.file(join(savedToolDir(ctx.configDir, "tg_dir"), "artifact.json")).exists(),
    ).toBe(true);

    await dispatchToolgenRpc("toolgen.revoke", { toolId: "tg_dir" }, ctx);

    expect(
      await Bun.file(join(savedToolDir(ctx.configDir, "tg_dir"), "artifact.json")).exists(),
    ).toBe(false);
  });

  test("toolgen.revoke reports savedRemoved for a row the registry never loaded", async () => {
    // The tool most likely to be revoked: saved on disk, but skipped at load because it failed
    // verification, so it is absent from `#saved` entirely. Deriving the disclosure from registry
    // membership alone would report `false` here and read as "there was nothing to revoke".
    const ctx = makeCtx();
    insertGeneratedToolRow(ctx.gateDeps.db, "tg_broken", { disabledReason: "signature_mismatch" });

    const out = await dispatchToolgenRpc("toolgen.revoke", { toolId: "tg_broken" }, ctx);

    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toEqual({ revoked: true, savedRemoved: true });
    expect(getSavedTool(ctx.gateDeps.db, "tg_broken")).toBeNull();
  });

  test("toolgen.revoke leaves a NEIGHBOURING saved tool completely alone", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.registerSaved(makeSavedEnvelope("keep"));
    ctx.gateDeps.registry.registerSaved(makeSavedEnvelope("drop"));
    insertGeneratedToolRow(ctx.gateDeps.db, "keep");
    insertGeneratedToolRow(ctx.gateDeps.db, "drop");

    await dispatchToolgenRpc("toolgen.revoke", { toolId: "drop" }, ctx);

    expect(getSavedTool(ctx.gateDeps.db, "keep")).not.toBeNull();
    expect(ctx.gateDeps.registry.savedTools().map((t) => t.toolId)).toEqual(["keep"]);
  });

  // The handler's docstring has always claimed the drops are "all attempted unconditionally". A
  // sequential `await` chain does not deliver that, and the gap bit hardest exactly where the
  // ordering is most deliberate: the `generated_tool` ROW is deleted BEFORE `removeSavedDir` runs,
  // so a rejection there -- a locked `saved/<toolId>/index.ts` on Windows is the realistic
  // trigger -- skipped BOTH remaining drops, leaving every `toolgen.<toolId>.*` Vault credential
  // in the OS keychain with no row left to show anything was outstanding, after a revoke the owner
  // was told had completed. Replacing the handler's `drop()` isolation with a plain `await` chain
  // reproduces it: `revokeCredentialsForToolCalls` comes back empty.
  test("toolgen.revoke still drops the script and the Vault credentials when removeSavedDir REJECTS", async () => {
    const base = makeCtx();
    const ctx: TestCtx = {
      ...base,
      removeSavedDir: async (toolId: string) => {
        base.removeSavedDirCalls.push(toolId);
        throw new Error("EBUSY: saved/tg_locked/index.ts is locked by another process");
      },
    };
    ctx.gateDeps.registry.registerSaved(makeSavedEnvelope("tg_locked"));
    insertGeneratedToolRow(ctx.gateDeps.db, "tg_locked");
    await writeToolCredential(ctx.vault, "tg_locked", "api.example.com", {
      type: "bearer",
      token: "s3cret",
    });

    // Still surfaced, not swallowed: reporting a clean withdrawal that did not happen would be a
    // worse defect than the one this test covers.
    await expect(
      dispatchToolgenRpc("toolgen.revoke", { toolId: "tg_locked" }, ctx),
    ).rejects.toThrow("EBUSY");

    expect(ctx.removeSavedDirCalls).toEqual(["tg_locked"]);
    // The point of the fix: the two drops AFTER the failing one still ran, and the credential is
    // really gone from the Vault -- not merely requested via a call counter.
    expect(ctx.removeScriptCalls).toEqual(["tg_locked"]);
    expect(ctx.revokeCredentialsForToolCalls).toEqual(["tg_locked"]);
    expect(await ctx.vault.get("toolgen.tg_locked.api_pexample_pcom")).toBeNull();
    // And the drops BEFORE it are unaffected -- the row is gone, so nothing is left claiming the
    // standing approval still stands.
    expect(getSavedTool(ctx.gateDeps.db, "tg_locked")).toBeNull();
    expect(ctx.gateDeps.registry.savedTools()).toEqual([]);
  });

  // Failure at the very FIRST drop, plus a second failure later, so this pins two things at once:
  // every later drop still runs, and the error the caller sees is the FIRST one (the diagnosis),
  // not whichever happened to fail last.
  test("toolgen.revoke attempts every drop when the FIRST one rejects, and surfaces the first failure", async () => {
    const base = makeCtx();
    const ctx: TestCtx = {
      ...base,
      removeSavedDir: async (toolId: string) => {
        base.removeSavedDirCalls.push(toolId);
        throw new Error("second-failure");
      },
    };
    // A live child whose close() rejects -- `ToolgenRegistry.revoke` awaits it, so this is drop 1
    // rejecting for real rather than a stubbed registry.
    ctx.gateDeps.registry.register(makeEnvelope("tg_first", "s1"), async () => {
      throw new Error("first-failure: child would not close");
    });
    insertGeneratedToolRow(ctx.gateDeps.db, "tg_first");
    await writeToolCredential(ctx.vault, "tg_first", "api.example.com", {
      type: "bearer",
      token: "s3cret",
    });

    await expect(dispatchToolgenRpc("toolgen.revoke", { toolId: "tg_first" }, ctx)).rejects.toThrow(
      "first-failure",
    );

    expect(getSavedTool(ctx.gateDeps.db, "tg_first")).toBeNull();
    expect(ctx.removeSavedDirCalls).toEqual(["tg_first"]);
    expect(ctx.removeScriptCalls).toEqual(["tg_first"]);
    expect(ctx.revokeCredentialsForToolCalls).toEqual(["tg_first"]);
    expect(await ctx.vault.get("toolgen.tg_first.api_pexample_pcom")).toBeNull();
  });

  // `deleteCredentialsForTool` deletes `toolgen.<toolId>.*` by PREFIX, and `signing` is a
  // well-formed tool id whose prefix is byte-for-byte the artifact-signing keypair's. Losing that
  // keypair makes every saved tool on the machine permanently `pubkey_unavailable` -- and, before
  // the revoke fix above, unclearable as well. Two independent checks: this boundary refusal, and
  // the prefix exclusion inside `deleteCredentialsForTool` itself
  // (`toolgen-credentials.test.ts`), so neither one alone carries the keyspace.
  test("toolgen.revoke REFUSES the reserved `signing` tool id and touches no Vault key", async () => {
    const ctx = makeCtx();
    await ctx.vault.set("toolgen.signing.privkey", "priv-seed");
    await ctx.vault.set("toolgen.signing.pubkey", "pub-key");

    await expect(dispatchToolgenRpc("toolgen.revoke", { toolId: "signing" }, ctx)).rejects.toThrow(
      ToolgenError,
    );

    expect(await ctx.vault.get("toolgen.signing.privkey")).toBe("priv-seed");
    expect(await ctx.vault.get("toolgen.signing.pubkey")).toBe("pub-key");
    // Refused BEFORE anything ran -- not "ran and happened to skip the keys".
    expect(ctx.revokeCredentialsForToolCalls).toEqual([]);
    expect(ctx.removeScriptCalls).toEqual([]);
    expect(ctx.removeSavedDirCalls).toEqual([]);
  });

  test("the `signing` refusal carries its own named code, distinct from a malformed id", async () => {
    const ctx = makeCtx();
    // Callers branch on `.code`, never on message text (`ToolgenError`'s docstring).
    await expect(
      dispatchToolgenRpc("toolgen.revoke", { toolId: "signing" }, ctx),
    ).rejects.toMatchObject({ code: ERR_TOOLGEN_TOOL_ID_RESERVED });
    await expect(
      dispatchToolgenRpc("toolgen.revoke", { toolId: "../../etc/passwd" }, ctx),
    ).rejects.toMatchObject({ code: ERR_TOOLGEN_TOOL_ID_INVALID });
  });

  test("toolgen.credentialSet refuses the reserved id too, before composing a Vault key", async () => {
    // `toolgen.credentialSet` is the OTHER method whose caller-supplied id becomes part of a Vault
    // key. Its `credentialHosts` membership check already fails closed for an unknown tool, but
    // that puts the keyspace boundary two steps away from the string that addresses it.
    const ctx = makeCtx();
    await expect(
      dispatchToolgenRpc(
        "toolgen.credentialSet",
        { toolId: "signing", host: "privkey", binding: { type: "bearer", token: "t" } },
        ctx,
      ),
    ).rejects.toMatchObject({ code: ERR_TOOLGEN_TOOL_ID_RESERVED });
  });

  test("toolgen.revoke without toolId is an invalid-params error", async () => {
    await expect(dispatchToolgenRpc("toolgen.revoke", {}, makeCtx())).rejects.toMatchObject(
      invalidParams("toolId"),
    );
  });
});
