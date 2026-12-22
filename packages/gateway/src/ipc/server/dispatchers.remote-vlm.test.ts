import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { buildMediaPassDeps } from "../../multimodal/build-media-pass-deps.ts";
import { findCandidates } from "../../multimodal/media-discovery.ts";
import { createGrant } from "../../multimodal/media-grant-store.ts";
import { UNDERSTANDING_VERSION } from "../../multimodal/media-types.ts";
import { loadMultimodalConfig, type MultimodalConfig } from "../../multimodal/multimodal-config.ts";
import { createMockVault } from "../../vault/mock.ts";
import { buildMediaPassDepsInput, isRemoteVlmVendorEnabled } from "./dispatchers.ts";
import { setupDispatchersTests } from "./testing/dispatchers.test-helpers.ts";

const { trackedDb } = setupDispatchersTests();

describe("tryDispatchPhase4Rpc", () => {
  /**
   * THE most important test in this file for PR 4: `buildMediaPassDepsInput` (this file) and
   * `buildMediaPassDeps` (build-media-pass-deps.ts) BOTH silently dropped `config.remoteVlm`
   * before this fix, and every individual unit test for either function still passed — the mapper
   * tests never asserted the field existed at all, and `build-media-pass-deps.test.ts`'s own
   * `remoteFor` tests always constructed `BuildMediaPassDepsInput` BY HAND with `remoteVlm` set
   * directly, so they never exercised the mapper this dispatcher actually calls. This test chains
   * the two REAL production functions together, starting from a `MultimodalConfig` (the shape
   * `loadMultimodalConfig` returns) exactly as `tryDispatchMediaRpc` does, and then drives BOTH
   * downstream consumers of the resulting value to a real behavioural outcome — not just an
   * intermediate field equality — which a unit test of the mapper alone cannot catch: reverting
   * either the `buildMediaPassDepsInput` forwarding line OR the `buildMediaPassDeps` assignment
   * line reds this test, but would leave every pre-existing `remoteFor`/discovery test green.
   */
  test("config.remoteVlm reaches BOTH gate.remoteFor and MediaPassDeps.remoteVendor end to end (Task 15 wiring fix)", () => {
    const db = trackedDb();

    // Seed a locally-understood image, mirroring media-discovery.test.ts's own
    // `seedUnderstoodImage` fixture — the exact shape PR 4's re-offer clause exists to handle.
    upsertIndexedItem(db, {
      service: "google_drive",
      type: "file",
      externalId: "img-1",
      title: "img-1",
      bodyPreview: "",
      modifiedAt: 1000,
      syncedAt: 1000,
      metadata: { mimeType: "image/png" },
    });
    const itemId = db
      .query<{ id: string }, []>("SELECT id FROM item WHERE external_id = 'img-1'")
      .get()?.id as string;
    upsertIndexedItem(db, {
      service: "nimbus",
      type: "image_understanding",
      externalId: `${itemId}:understanding`,
      title: "Caption — img-1",
      bodyPreview: "a caption",
      modifiedAt: 1000,
      syncedAt: 1000,
      metadata: {
        derivedFrom: itemId,
        understandingVersion: UNDERSTANDING_VERSION,
        isLocal: true,
        model: "qwen2.5vl:7b",
      },
    });
    createGrant(db, { itemId, modality: "image", modelVendor: "openai", nowMs: 1000 });

    const config: MultimodalConfig = {
      enabled: true,
      vlmBaseUrl: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
      maxFrames: 8,
      fetchBudgetBytes: 2 * 1024 * 1024 * 1024,
      preferRenditions: false,
      remoteVlm: "openai",
    };
    const input = buildMediaPassDepsInput({
      db,
      configDir: undefined,
      dataDir: "/tmp",
      config,
      capabilityDisabled: false,
      vault: createMockVault(),
      // The parent opt-in gate (Finding 1, § 18.2) is a SEPARATE concern from the mapper wiring
      // this test proves — forced `true` here so this test still isolates the ONE thing it names.
      // See "a configured remote_vlm with no matching [llm.remote.<vendor>].enabled..." below for
      // the parent-gate behaviour itself, proven through the real production wiring.
      remoteVlmVendorEnabled: true,
    });
    const deps = buildMediaPassDeps(input);

    // Consumer 1: `MediaPassDeps.remoteVendor` (media-discovery.ts's `findCandidates`). Before the
    // fix this is `undefined` even though `config.remoteVlm` is "openai", and the granted item is
    // never re-offered.
    expect(deps.remoteVendor).toBe("openai");
    expect(
      findCandidates(db, { limit: 10, remoteVendor: deps.remoteVendor }).map((c) => c.itemId),
    ).toEqual([itemId]);

    // Consumer 2: `gate.remoteFor` (build-media-pass-deps.ts's `buildRemoteFor`). Before the fix
    // `input.remoteVlm` is `undefined` regardless of `config.remoteVlm`, so `remoteFor` is
    // `undefined` unconditionally and no artifact can ever reach a remote model.
    const candidate = findCandidates(db, { limit: 10, remoteVendor: deps.remoteVendor })[0];
    expect(candidate).toBeDefined();
    if (candidate === undefined) throw new Error("fixture");
    const understander = deps.gate.remoteFor?.(candidate);
    expect(understander).toBeDefined();
    expect(understander?.isLocal).toBe(false);
  });

  /**
   * Finding 1 of the 2026-09-05 whole-branch review (spec § 18.1 gate 3, § 18.2): `[multimodal]
   * remote_vlm` naming a vendor must not be sufficient on its own -- that vendor's OWN
   * `[llm.remote.<vendor>].enabled` opt-in must also be on, since `openai.api_key` is shared with
   * the embedding runtime (`llm/vendor-vault-keys.ts`) and a credential that merely exists must
   * never itself enable sending photos to a vendor. This drives the REAL production wiring --
   * `loadMultimodalConfig` + `isRemoteVlmVendorEnabled` + `buildMediaPassDepsInput` -- against a
   * real nimbus.toml with `[multimodal] remote_vlm = "openai"` but NO `[llm.remote.openai]` table
   * at all, proving the parent-disabled case means "no remote arm at all", not a refusal deferred
   * to `describe()`: the granted item is not even re-offered by `findCandidates`.
   */
  test("a configured remote_vlm with no matching [llm.remote.<vendor>].enabled produces no remote arm at all (Finding 1)", () => {
    const configDir = mkdtempSync(join(tmpdir(), "disp-media-parent-gate-"));
    writeFileSync(
      join(configDir, "nimbus.toml"),
      '[multimodal]\nenabled = true\nremote_vlm = "openai"\n',
      "utf8",
    );
    const db = trackedDb();

    upsertIndexedItem(db, {
      service: "google_drive",
      type: "file",
      externalId: "img-1",
      title: "img-1",
      bodyPreview: "",
      modifiedAt: 1000,
      syncedAt: 1000,
      metadata: { mimeType: "image/png" },
    });
    const itemId = db
      .query<{ id: string }, []>("SELECT id FROM item WHERE external_id = 'img-1'")
      .get()?.id as string;
    upsertIndexedItem(db, {
      service: "nimbus",
      type: "image_understanding",
      externalId: `${itemId}:understanding`,
      title: "Caption — img-1",
      bodyPreview: "a caption",
      modifiedAt: 1000,
      syncedAt: 1000,
      metadata: {
        derivedFrom: itemId,
        understandingVersion: UNDERSTANDING_VERSION,
        isLocal: true,
        model: "qwen2.5vl:7b",
      },
    });
    createGrant(db, { itemId, modality: "image", modelVendor: "openai", nowMs: 1000 });

    const config = loadMultimodalConfig(configDir);
    expect(config.remoteVlm).toBe("openai"); // sanity: the vendor IS configured

    // The exact resolver `tryDispatchMediaRpc` calls in production.
    const remoteVlmVendorEnabled = isRemoteVlmVendorEnabled(config.remoteVlm, configDir);
    expect(remoteVlmVendorEnabled).toBe(false); // no [llm.remote.openai] table at all

    const deps = buildMediaPassDeps(
      buildMediaPassDepsInput({
        db,
        configDir,
        dataDir: "/tmp",
        config,
        capabilityDisabled: false,
        vault: createMockVault(),
        remoteVlmVendorEnabled,
      }),
    );

    // No remote arm at all: the granted item is not even re-offered.
    expect(deps.remoteVendor).toBeUndefined();
    expect(findCandidates(db, { limit: 10, remoteVendor: deps.remoteVendor })).toEqual([]);
    expect(deps.gate.remoteFor).toBeUndefined();
  });

  test("[llm.remote.<vendor>] present but enabled = false ALSO fails the parent gate closed", () => {
    const configDir = mkdtempSync(join(tmpdir(), "disp-media-parent-gate-disabled-"));
    writeFileSync(
      join(configDir, "nimbus.toml"),
      '[multimodal]\nenabled = true\nremote_vlm = "openai"\n\n' +
        '[llm.remote.openai]\nenabled = false\nmodel = "gpt-5"\n',
      "utf8",
    );
    const config = loadMultimodalConfig(configDir);
    expect(isRemoteVlmVendorEnabled(config.remoteVlm, configDir)).toBe(false);
  });

  test("isRemoteVlmVendorEnabled is true once [llm.remote.<vendor>] itself opts in", () => {
    const configDir = mkdtempSync(join(tmpdir(), "disp-media-parent-gate-enabled-"));
    writeFileSync(
      join(configDir, "nimbus.toml"),
      '[multimodal]\nenabled = true\nremote_vlm = "openai"\n\n' +
        '[llm.remote.openai]\nenabled = true\nmodel = "gpt-5"\n',
      "utf8",
    );
    const config = loadMultimodalConfig(configDir);
    expect(isRemoteVlmVendorEnabled(config.remoteVlm, configDir)).toBe(true);
  });
});
