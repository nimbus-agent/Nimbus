import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetLayeredConfigForTests } from "../../config/layered-config.ts";
import { InMemoryDiscoveryProvider } from "../../federation/discovery.ts";
import { PeerPairing } from "../../federation/peer-pairing.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { listActiveGrants } from "../../multimodal/media-grant-store.ts";
import { phase4RpcSkipped, type ServerCtx } from "./context.ts";
import { tryDispatchPhase4Rpc } from "./dispatchers.ts";
import {
  makeCtx,
  makePolicyRpcCtx,
  setupDispatchersTests,
  statusReadersFixture,
} from "./testing/dispatchers.test-helpers.ts";
import { rpcVaultOrMethodNotFound } from "./vault-dispatch.ts";

const { trackedDb } = setupDispatchersTests();

describe("tryDispatchPhase4Rpc", () => {
  test("walks the chain and returns the dispatcher's skip sentinel for non-matching method", async () => {
    const { ctx } = makeCtx();
    const out = await tryDispatchPhase4Rpc(ctx, "engine.ask", {}, "c1");
    expect(out).toBe(phase4RpcSkipped);
  });
  test("metrics.dora bubbles up the configDir error", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchPhase4Rpc(ctx, "metrics.dora", {}, "c1")).rejects.toThrow(
      /configDir is required/,
    );
  });
  test("preflight.* path is reached via chain", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchPhase4Rpc(ctx, "deploy.preflight", {}, "c1")).rejects.toThrow(
      /configDir is required/,
    );
  });
  test("data.* path is reached via chain (bubbles output error)", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchPhase4Rpc(ctx, "data.export", {}, "c1")).rejects.toThrow(/output/);
  });
  test("lan.getStatus hit through chain", async () => {
    const { ctx } = makeCtx();
    const out = (await tryDispatchPhase4Rpc(ctx, "lan.getStatus", {}, "c1")) as Record<
      string,
      unknown
    >;
    expect(out["enabled"]).toBe(false);
  });
  test("filesystem.ensureRoot hit through chain (registers a git repo)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "disp-fs-"));
    mkdirSync(join(dir, ".git"));
    const cfg = mkdtempSync(join(tmpdir(), "disp-fs-cfg-"));
    const { ctx } = makeCtx({ configDir: cfg });
    const out = (await tryDispatchPhase4Rpc(ctx, "filesystem.ensureRoot", { path: dir }, "c1")) as {
      path: string;
      added: boolean;
    };
    expect(out.added).toBe(true);
  });
  test("filesystem.ensureRoot bubbles the configDir error via chain", async () => {
    const { ctx } = makeCtx();
    await expect(
      tryDispatchPhase4Rpc(ctx, "filesystem.ensureRoot", { path: tmpdir() }, "c1"),
    ).rejects.toThrow(/configDir is required/);
  });
  test("audit.verify falls through audit chain when not configured", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchPhase4Rpc(ctx, "audit.verify", {}, "c1")).rejects.toBeDefined();
  });
  test("policy.show hit through chain", async () => {
    const { ctx } = makeCtx({ policyRpcCtx: makePolicyRpcCtx() });
    const out = await tryDispatchPhase4Rpc(ctx, "policy.show", {}, "c1");
    expect(out).toMatchObject({ org: "acme" });
  });
  test("admin.status hit through chain", async () => {
    const { ctx } = makeCtx({ statusReaders: statusReadersFixture });
    const out = (await tryDispatchPhase4Rpc(ctx, "admin.status", {}, "c1")) as Record<
      string,
      unknown
    >;
    expect(out["connectors"]).toBeDefined();
  });
  test("team.auditMerged hit through chain (local-only stream)", async () => {
    const localIndex = new LocalIndex(trackedDb());
    const { ctx } = makeCtx({
      localIndex,
      federationDiscovery: new InMemoryDiscoveryProvider(),
      federationPairing: new PeerPairing(localIndex),
    });
    const out = (await tryDispatchPhase4Rpc(
      ctx,
      "team.auditMerged",
      { namespace: "ns" },
      "c1",
    )) as Record<string, unknown>;
    expect(Array.isArray(out["entries"])).toBe(true);
  });
  test("media.understand hit through chain (returns a MediaPassSummary, not a skip)", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const dataDir = mkdtempSync(join(tmpdir(), "disp-media-data-"));
    const { ctx } = makeCtx({
      localIndex,
      dataDir,
      // An EMPTY disabled set — the capability is permitted, and the pass still returns an empty
      // summary because `[multimodal] enabled` is false in this fixture. Supplying the accessor is
      // the point: without it the dispatcher now refuses, which is the intended fail-closed shape.
      mediaRpcCtx: { enforced: { capabilitiesDisabled: new Set<string>() } },
    });
    const out = await tryDispatchPhase4Rpc(ctx, "media.understand", {}, "c1");
    // The regression this guards against: deleting the PHASE4_PLATFORM_DISPATCHERS entry makes
    // this come back `phase4RpcSkipped` instead of a real MediaPassSummary — every other suite
    // stays green, because nothing else drives `media.understand` through the real dispatch path.
    expect(out).not.toBe(phase4RpcSkipped);
    expect(out).toMatchObject({
      understood: 0,
      skipped: 0,
      lastItemId: null,
      skippedByReason: expect.any(Object),
    });
  });
  test("tour.plan hit through chain (returns a TourPlan, not a skip)", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const out = await tryDispatchPhase4Rpc(ctx, "tour.plan", {}, "c1");
    // The regression this guards against: deleting the PHASE4_PLATFORM_DISPATCHERS entry (or the
    // outer routing match on the served handler map) makes this come back `phase4RpcSkipped`
    // instead of a real TourPlan — a unit test calling `dispatchTourRpc` directly cannot catch
    // that, because it bypasses this outer layer entirely.
    expect(out).not.toBe(phase4RpcSkipped);
    expect(out).toMatchObject({ steps: [], skipped: expect.any(Array) });
  });
  test("locality.report hit through chain (returns a LocalityReport, not a skip)", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex, dbPath: ":memory:" });
    const out = await tryDispatchPhase4Rpc(ctx, "locality.report", {}, "c1");
    // Same regression this guards against as the tour.plan case above: a handler-only unit test
    // (dispatchLocalityRpc directly) cannot catch the array entry or the outer routing match
    // going missing — it would still come back `phase4RpcSkipped` over a real socket.
    expect(out).not.toBe(phase4RpcSkipped);
    expect(out).toMatchObject({ db: { path: ":memory:", bytes: 0 } });
  });
  test("catalog.list hit through chain (returns the catalog, not a skip)", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "nimbus-catalog-chain-"));
    try {
      const { ctx } = makeCtx({ localIndex: new LocalIndex(trackedDb()), configDir });
      const out = await tryDispatchPhase4Rpc(ctx, "catalog.list", {}, "c1");
      expect(out).not.toBe(phase4RpcSkipped);
      expect((out as { agents: unknown[] }).agents).toHaveLength(24);
    } finally {
      forgetLayeredConfigForTests(configDir);
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  describe("media.allowRemote / media.grants.list / media.grants.revoke (Task 15)", () => {
    function withGrantsCtx(overrides: Partial<ServerCtx["options"]> = {}) {
      const db = trackedDb();
      const localIndex = new LocalIndex(db);
      const { ctx } = makeCtx({ localIndex, ...overrides });
      return { db, ctx };
    }

    test("all three hit through the chain (not phase4RpcSkipped) — the widened membership guard", async () => {
      const { ctx } = withGrantsCtx();
      const list = await tryDispatchPhase4Rpc(ctx, "media.grants.list", {}, "c1");
      expect(list).not.toBe(phase4RpcSkipped);
      expect(list).toMatchObject({ grants: [] });

      const revoke = await tryDispatchPhase4Rpc(ctx, "media.grants.revoke", { itemId: "i1" }, "c1");
      expect(revoke).not.toBe(phase4RpcSkipped);
      expect(revoke).toMatchObject({ revoked: 0 });
    });

    test("media.allowRemote writes a real grant through the store and media.grants.list sees it", async () => {
      const configDir = mkdtempSync(join(tmpdir(), "disp-media-grants-"));
      writeFileSync(
        join(configDir, "nimbus.toml"),
        '[multimodal]\nenabled = true\nremote_vlm = "openai"\n',
        "utf8",
      );
      const db = trackedDb();
      const localIndex = new LocalIndex(db);
      upsertIndexedItem(db, {
        service: "google_drive",
        type: "file",
        externalId: "img-1",
        title: "chart.png",
        bodyPreview: "",
        modifiedAt: 1000,
        syncedAt: 1000,
        metadata: { mimeType: "image/png" },
      });
      const itemId = db
        .query<{ id: string }, []>("SELECT id FROM item WHERE external_id = 'img-1'")
        .get()?.id as string;
      const { ctx } = makeCtx({ localIndex, configDir });

      const out = await tryDispatchPhase4Rpc(
        ctx,
        "media.allowRemote",
        { itemIds: [itemId], vendor: "openai" },
        "c1",
      );
      expect(out).toMatchObject({ granted: 1, alreadyGranted: 0 });

      // Proof this actually reached `media-grant-store.ts` (D27(b)-confined), not a stub: the row
      // is readable back through the store's own `listActiveGrants`.
      expect(listActiveGrants(db)).toMatchObject([{ itemId, modelVendor: "openai" }]);

      const listOut = await tryDispatchPhase4Rpc(ctx, "media.grants.list", {}, "c1");
      expect(listOut).toMatchObject({
        grants: [{ itemId, title: "chart.png", modelVendor: "openai" }],
      });

      const revokeOut = await tryDispatchPhase4Rpc(ctx, "media.grants.revoke", { itemId }, "c1");
      expect(revokeOut).toMatchObject({ revoked: 1 });
      expect(listActiveGrants(db)).toEqual([]);
    });

    test("media.allowRemote REFUSES a vendor that does not match the configured remote_vlm", async () => {
      const configDir = mkdtempSync(join(tmpdir(), "disp-media-grants-mismatch-"));
      writeFileSync(
        join(configDir, "nimbus.toml"),
        '[multimodal]\nenabled = true\nremote_vlm = "openai"\n',
        "utf8",
      );
      const { ctx } = withGrantsCtx({ configDir });
      await expect(
        tryDispatchPhase4Rpc(
          ctx,
          "media.allowRemote",
          { itemIds: ["i1"], vendor: "anthropic" },
          "c1",
        ),
      ).rejects.toThrow(/does not match the configured/);
    });

    test("media.allowRemote REFUSES every vendor when [multimodal] remote_vlm is unset", async () => {
      const { ctx } = withGrantsCtx();
      await expect(
        tryDispatchPhase4Rpc(ctx, "media.allowRemote", { itemIds: ["i1"], vendor: "openai" }, "c1"),
      ).rejects.toThrow(/no remote vision vendor is configured/);
    });

    test("all three require LocalIndex, same as media.understand", async () => {
      const { ctx } = makeCtx();
      await expect(tryDispatchPhase4Rpc(ctx, "media.allowRemote", {}, "c1")).rejects.toThrow(
        /requires LocalIndex/,
      );
      await expect(tryDispatchPhase4Rpc(ctx, "media.grants.list", {}, "c1")).rejects.toThrow(
        /requires LocalIndex/,
      );
      await expect(tryDispatchPhase4Rpc(ctx, "media.grants.revoke", {}, "c1")).rejects.toThrow(
        /requires LocalIndex/,
      );
    });

    // Unlike media.understand, none of the three needs dataDir or mediaRpcCtx: a grant is a row
    // in the local index, not a model call, so no scratch dir and no org-policy accessor are
    // required to write, list or revoke one.
    test("none of the three requires dataDir or mediaRpcCtx", async () => {
      const { ctx } = withGrantsCtx(); // no dataDir, no mediaRpcCtx
      await expect(tryDispatchPhase4Rpc(ctx, "media.grants.list", {}, "c1")).resolves.toMatchObject(
        { grants: [] },
      );
    });

    /**
     * Review finding (CodeRabbit, PR 4): `loadMultimodalConfig` used to be resolved unconditionally
     * for all three methods, so a well-formed but non-loopback `vlm_base_url` (which
     * `loadMultimodalConfig` REFUSES loudly, `MultimodalConfigError`) blocked `media.grants.list`
     * and `media.grants.revoke` too, even though neither reads `configuredRemoteVlm`. Revocation is
     * the WITHDRAWAL path for consent and must not fail for a reason unrelated to grants.
     */
    test("a non-loopback vlm_base_url blocks media.allowRemote but NOT media.grants.list/revoke", async () => {
      const configDir = mkdtempSync(join(tmpdir(), "disp-media-bad-vlm-url-"));
      writeFileSync(
        join(configDir, "nimbus.toml"),
        '[multimodal]\nenabled = true\nvlm_base_url = "http://example.com:11434"\n',
        "utf8",
      );
      const { ctx } = withGrantsCtx({ configDir });

      await expect(
        tryDispatchPhase4Rpc(ctx, "media.allowRemote", { itemIds: ["i1"], vendor: "openai" }, "c1"),
      ).rejects.toThrow(/not a loopback address/);

      await expect(tryDispatchPhase4Rpc(ctx, "media.grants.list", {}, "c1")).resolves.toMatchObject(
        { grants: [] },
      );
      await expect(
        tryDispatchPhase4Rpc(ctx, "media.grants.revoke", { itemId: "i1" }, "c1"),
      ).resolves.toMatchObject({ revoked: 0 });
    });
  });

  test("an unregistered method through the same path still 404s (negative control)", async () => {
    const { ctx } = makeCtx();
    const phase4Out = await tryDispatchPhase4Rpc(ctx, "definitely.notAMethod", {}, "c1");
    // Proves the chain can actually discriminate: `media.understand` above did NOT come back
    // this way, so the positive assertion cannot be passing because everything comes back a hit.
    expect(phase4Out).toBe(phase4RpcSkipped);
    // The literal `-32601` the caller sees: `dispatchMethod` (server.ts) falls through to this
    // exact function once phase4 has declined, so this is the real next stage of the same path,
    // not a different one — see `rpcVaultOrMethodNotFound`'s own "unknown non-vault method ->
    // -32601" test in vault-dispatch.test.ts for the same assertion on that function alone.
    await expect(rpcVaultOrMethodNotFound(ctx, "definitely.notAMethod", {}, "c1")).rejects.toThrow(
      /Method not found/,
    );
  });
});
