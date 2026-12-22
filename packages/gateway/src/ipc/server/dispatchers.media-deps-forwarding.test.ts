import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../../index/local-index.ts";
import { buildMediaPassDeps } from "../../multimodal/build-media-pass-deps.ts";
import type { MultimodalConfig } from "../../multimodal/multimodal-config.ts";
import { createMockVault } from "../../vault/mock.ts";
import { buildMediaPassDepsInput, tryDispatchPhase4Rpc } from "./dispatchers.ts";
import { makeCtx, setupDispatchersTests } from "./testing/dispatchers.test-helpers.ts";

const { trackedDb } = setupDispatchersTests();

describe("tryDispatchPhase4Rpc", () => {
  test("media.understand derives its egress sourceId from the server-derived clientId/kind, not a hand-built one", async () => {
    // Same shape as `tryDispatchAgentsRpc`'s equivalent test above: `tryDispatchMediaRpc` has no
    // injectable seam over `buildMediaPassDepsInput`/`buildMediaPassDeps` themselves, so this
    // observes the wiring through the one seam that IS injectable — `ctx.getClientKind` — rather
    // than asserting on an un-mockable internal call.
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const dataDir = mkdtempSync(join(tmpdir(), "disp-media-source-"));
    const { ctx } = makeCtx({
      localIndex,
      dataDir,
      mediaRpcCtx: { enforced: { capabilitiesDisabled: new Set<string>() } },
    });
    const getClientKindCalls: string[] = [];
    ctx.getClientKind = (clientId: string) => {
      getClientKindCalls.push(clientId);
      return "mcp";
    };

    await tryDispatchPhase4Rpc(ctx, "media.understand", {}, "client-xyz");

    // "client-xyz" is deliberately not a valid ClientKind and "mcp" is deliberately not the
    // clientId used here, so a clientId/kind swap at the call site cannot coincidentally pass.
    expect(getClientKindCalls).toEqual(["client-xyz"]);
  });
  test("buildMediaPassDepsInput forwards vlmBaseUrl/vlmModel/maxFrames/fetchBudgetBytes/preferRenditions/vault by VALUE, not just by shape", () => {
    // Task 8 fix round 1: `vlmBaseUrl`/`vlmModel`/`maxFrames` are OPTIONAL on
    // `BuildMediaPassDepsInput` and default internally inside `buildMediaPassDeps`, so deleting the
    // three forwarding lines here fails no type check and no `media.understand` result — the exact
    // "parses, validates, silently ignored" shape the org-policy fix itself closed. `fetchBudgetBytes`
    // and `preferRenditions` were the review's Important 3 finding: PR 3 added the config keys but
    // this mapping stopped at three fields, so the running byte budget — this PR's headline
    // feature — was un-configurable in production. This asserts on the returned VALUES, and uses
    // distinct non-default values so a field SWAP (e.g. forwarding `vlmModel`'s value into the
    // `vlmBaseUrl` slot) is caught too, not just a deletion.
    const db = trackedDb();
    const vault = createMockVault();
    const config: MultimodalConfig = {
      enabled: true,
      vlmBaseUrl: "http://198.51.100.7:9999",
      vlmModel: "distinctly-non-default-vlm-model",
      maxFrames: 37,
      fetchBudgetBytes: 1024 * 1024 * 1024,
      preferRenditions: true,
      remoteVlm: null,
    };
    const out = buildMediaPassDepsInput({
      db,
      configDir: undefined,
      dataDir: "/tmp",
      config,
      capabilityDisabled: true,
      vault,
    });
    expect(out.vlmBaseUrl).toBe("http://198.51.100.7:9999");
    expect(out.vlmModel).toBe("distinctly-non-default-vlm-model");
    expect(out.maxFrames).toBe(37);
    expect(out.capabilityDisabled).toBe(true);
    expect(out.enabled).toBe(true);
    expect(out.fetchBudgetBytes).toBe(1024 * 1024 * 1024);
    expect(out.preferRenditions).toBe(true);
    // Reference equality, not merely "some vault" — proof the SAME instance `ctx.options.vault`
    // carries through, not a freshly constructed one that would authenticate as nobody.
    expect(out.vault).toBe(vault);
    // The three original values are pairwise distinct, so any two-field swap among them is
    // independently observable by the three equality assertions above (none passes by accident).
    expect(new Set([out.vlmBaseUrl, out.vlmModel, String(out.maxFrames)]).size).toBe(3);
  });

  /**
   * Task 15's fix, first half: `remoteVlm` is the sixth field this mapper silently dropped before
   * this fix (see the describe-level comment above for the pattern this repeats). Asserting the
   * VALUE, not just presence, so a swap against another field is caught too — this alone is NOT
   * proof the feature works end to end, only that the mapper carries the value; see the dedicated
   * "config.remoteVlm reaches BOTH ..." test below for the behavioural half.
   */
  test("buildMediaPassDepsInput forwards remoteVlm by VALUE", () => {
    const db = trackedDb();
    const vault = createMockVault();
    const config: MultimodalConfig = {
      enabled: true,
      vlmBaseUrl: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
      maxFrames: 8,
      fetchBudgetBytes: 2 * 1024 * 1024 * 1024,
      preferRenditions: false,
      remoteVlm: "openai",
    };
    const out = buildMediaPassDepsInput({
      db,
      configDir: undefined,
      dataDir: "/tmp",
      config,
      capabilityDisabled: false,
      vault,
    });
    expect(out.remoteVlm).toBe("openai");
  });

  test("buildMediaPassDepsInput forwards sourceId by VALUE when given, and omits it entirely when not", () => {
    const db = trackedDb();
    const vault = createMockVault();
    const config: MultimodalConfig = {
      enabled: true,
      vlmBaseUrl: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
      maxFrames: 8,
      fetchBudgetBytes: 2 * 1024 * 1024 * 1024,
      preferRenditions: false,
      remoteVlm: null,
    };
    const withLabel = buildMediaPassDepsInput({
      db,
      configDir: undefined,
      dataDir: "/tmp",
      config,
      capabilityDisabled: false,
      vault,
      sourceId: "mcp",
    });
    expect(withLabel.sourceId).toBe("mcp");

    // Omitted, not forwarded as `sourceId: undefined` — `exactOptionalPropertyTypes` distinguishes
    // the two, and `recordSyncEgress` treats an explicit key differently only at the type level;
    // this proves the object literal itself never carries the key when the caller didn't supply one.
    const withoutLabel = buildMediaPassDepsInput({
      db,
      configDir: undefined,
      dataDir: "/tmp",
      config,
      capabilityDisabled: false,
      vault,
    });
    expect("sourceId" in withoutLabel).toBe(false);
  });

  test("the vault buildMediaPassDepsInput forwards reaches a REAL bearerFor on the constructed deps, not the null-returning fallback", async () => {
    // Proof at the BEHAVIOURAL end of the wire, not just the intermediate `.vault` field: a
    // pre-populated cached OAuth token resolves through `buildMediaPassDeps`'s `cloudBearerFor`
    // ONLY if the vault this test set the token on is the one that actually reached it.
    const db = trackedDb();
    const vault = createMockVault();
    const farFuture = Date.now() + 24 * 60 * 60 * 1000;
    await vault.set(
      "google.oauth",
      JSON.stringify({ accessToken: "real-drive-token", refreshToken: "r", expiresAt: farFuture }),
    );
    const config: MultimodalConfig = {
      enabled: true,
      vlmBaseUrl: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
      maxFrames: 8,
      fetchBudgetBytes: 2 * 1024 * 1024 * 1024,
      preferRenditions: false,
      remoteVlm: null,
    };
    const deps = buildMediaPassDeps(
      buildMediaPassDepsInput({
        db,
        configDir: undefined,
        dataDir: "/tmp",
        config,
        capabilityDisabled: false,
        vault,
      }),
    );
    // NOT-NULL rather than the exact token, deliberately. The discriminator this test needs is
    // null-vs-non-null: an unforwarded vault short-circuits in `cloudBearerFor` BEFORE any token
    // resolver is reached, so reverting the wiring still reds this. Asserting the literal
    // "real-drive-token" additionally required the REAL `auth/google-access-token.ts`, which
    // `test/unit/connectors/google-drive-sync.test.ts` replaces with `mock.module` at module
    // scope — process-global and never restored. That made this test hostage to file ordering:
    // it passed on Windows and Linux and failed on macOS, where the mocking file happens to load
    // first and `bearerFor` returned "google-drive-stub-token". Value-independence is the fix.
    await expect(deps.cloudBytes.bearerFor("google_drive")).resolves.not.toBeNull();
  });
});
