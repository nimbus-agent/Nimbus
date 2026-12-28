import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMediaPassDeps } from "./build-media-pass-deps.ts";
import { createGrant } from "./media-grant-store.ts";
import { candidateFor, db } from "./testing/build-media-pass-deps.test-helpers.ts";

describe("buildMediaPassDeps — remote VLM wiring (Task 10)", () => {
  test("gate.remoteFor is undefined when no remote vendor is configured", () => {
    const deps = buildMediaPassDeps({
      db: db(),
      roots: [],
      enabled: true,
      capabilityDisabled: false,
      scratchDir: "/scratch",
    });
    expect(deps.gate.remoteFor).toBeUndefined();
  });

  /**
   * Task 15's wiring fix, second consumer: `MediaPassDeps.remoteVendor` (read by
   * `media-discovery.ts`'s `findCandidates` to re-offer a granted, locally-understood artifact —
   * spec § 19.1) was never populated at all, even though `buildRemoteFor`'s `remoteFor` arm
   * (tested throughout this describe block) already read `input.remoteVlm` correctly. A test that
   * only exercised `gate.remoteFor` could never have caught this half of the gap — see
   * `dispatchers.test.ts`'s end-to-end wiring test for the behavioural proof through
   * `findCandidates` itself.
   */
  test("remoteVendor is omitted from the returned deps when no remote vendor is configured", () => {
    const deps = buildMediaPassDeps({
      db: db(),
      roots: [],
      enabled: true,
      capabilityDisabled: false,
      scratchDir: "/scratch",
    });
    expect(deps.remoteVendor).toBeUndefined();
    expect("remoteVendor" in deps).toBe(false);
  });

  test("remoteVendor carries the configured vendor by VALUE, not just by shape", () => {
    const deps = buildMediaPassDeps({
      db: db(),
      roots: [],
      enabled: true,
      capabilityDisabled: false,
      scratchDir: "/scratch",
      remoteVlm: "openai",
      remoteVlmVendorEnabled: true,
    });
    expect(deps.remoteVendor).toBe("openai");
  });

  test("remoteFor returns undefined for an av candidate even when a vendor is configured — § 19.4, AV is local-only", () => {
    const deps = buildMediaPassDeps({
      db: db(),
      roots: [],
      enabled: true,
      capabilityDisabled: false,
      scratchDir: "/scratch",
      remoteVlm: "anthropic",
      remoteVlmVendorEnabled: true,
    });
    expect(deps.gate.remoteFor?.(candidateFor("av"))).toBeUndefined();
  });

  test("remoteFor returns undefined when there is no active grant for this artifact", () => {
    const deps = buildMediaPassDeps({
      db: db(),
      roots: [],
      enabled: true,
      capabilityDisabled: false,
      scratchDir: "/scratch",
      remoteVlm: "anthropic",
      remoteVlmVendorEnabled: true,
    });
    expect(deps.gate.remoteFor?.(candidateFor("image"))).toBeUndefined();
  });

  test("remoteFor returns a non-local understander once a vendor is configured AND an active grant exists", () => {
    const database = db();
    const candidate = candidateFor("image");
    createGrant(database, {
      itemId: candidate.itemId,
      modality: "image",
      modelVendor: "anthropic",
      nowMs: Date.now(),
    });
    const deps = buildMediaPassDeps({
      db: database,
      roots: [],
      enabled: true,
      capabilityDisabled: false,
      scratchDir: "/scratch",
      remoteVlm: "anthropic",
      remoteVlmVendorEnabled: true,
    });
    const understander = deps.gate.remoteFor?.(candidate);
    expect(understander).toBeDefined();
    // DERIVED from the provider, never restated (I34).
    expect(understander?.isLocal).toBe(false);
    expect(understander?.model).toBe("anthropic/claude-sonnet-5");
  });

  /**
   * Finding 1 of the 2026-09-05 whole-branch review (spec § 18.1 gate 3, § 18.2): `remote_vlm`
   * naming a vendor is not enough on its own — the vendor's OWN `[llm.remote.<vendor>].enabled`
   * opt-in must also be on, since `openai.api_key` is shared with the embedding runtime and a
   * credential that merely exists must never itself enable anything. `remoteVlmVendorEnabled`
   * defaults to `undefined` when omitted, which must mean OFF (fail-closed), never ON.
   */
  test("remoteFor is undefined when the vendor is configured but remoteVlmVendorEnabled is omitted (fail-closed default)", () => {
    const database = db();
    const candidate = candidateFor("image");
    createGrant(database, {
      itemId: candidate.itemId,
      modality: "image",
      modelVendor: "anthropic",
      nowMs: Date.now(),
    });
    const deps = buildMediaPassDeps({
      db: database,
      roots: [],
      enabled: true,
      capabilityDisabled: false,
      scratchDir: "/scratch",
      remoteVlm: "anthropic",
      // remoteVlmVendorEnabled deliberately omitted.
    });
    expect(deps.gate.remoteFor?.(candidate)).toBeUndefined();
    expect(deps.remoteVendor).toBeUndefined();
    expect("remoteVendor" in deps).toBe(false);
  });

  test("remoteFor is undefined when the vendor is configured but remoteVlmVendorEnabled is explicitly false, EVEN WITH an active grant", () => {
    const database = db();
    const candidate = candidateFor("image");
    createGrant(database, {
      itemId: candidate.itemId,
      modality: "image",
      modelVendor: "anthropic",
      nowMs: Date.now(),
    });
    const deps = buildMediaPassDeps({
      db: database,
      roots: [],
      enabled: true,
      capabilityDisabled: false,
      scratchDir: "/scratch",
      remoteVlm: "anthropic",
      remoteVlmVendorEnabled: false,
    });
    // "No remote arm at all" — a granted artifact is not even re-offered by `findCandidates`,
    // matching the finding's own wording, not merely a refusal deferred to `describe()`.
    expect(deps.gate.remoteFor?.(candidate)).toBeUndefined();
    expect(deps.remoteVendor).toBeUndefined();
  });

  test("a granted understander's isAvailable is false with no vault — vendorApiKey fails closed", async () => {
    const database = db();
    const candidate = candidateFor("image");
    createGrant(database, {
      itemId: candidate.itemId,
      modality: "image",
      modelVendor: "anthropic",
      nowMs: Date.now(),
    });
    const deps = buildMediaPassDeps({
      db: database,
      roots: [],
      enabled: true,
      capabilityDisabled: false,
      scratchDir: "/scratch",
      remoteVlm: "anthropic",
      remoteVlmVendorEnabled: true,
    });
    const understander = deps.gate.remoteFor?.(candidate);
    await expect(understander?.isAvailable()).resolves.toBe(false);
  });

  test("a granted understander's isAvailable is true once the vault carries the vendor's key", async () => {
    const database = db();
    const candidate = candidateFor("image");
    createGrant(database, {
      itemId: candidate.itemId,
      modality: "image",
      modelVendor: "anthropic",
      nowMs: Date.now(),
    });
    const deps = buildMediaPassDeps({
      db: database,
      roots: [],
      enabled: true,
      capabilityDisabled: false,
      scratchDir: "/scratch",
      remoteVlm: "anthropic",
      remoteVlmVendorEnabled: true,
      vault: {
        get: async (key: string) => (key === "anthropic.api_key" ? "sk-configured" : null),
        set: async () => {},
        delete: async () => {},
        listKeys: async () => [],
      },
    });
    const understander = deps.gate.remoteFor?.(candidate);
    await expect(understander?.isAvailable()).resolves.toBe(true);
  });

  test("a granted understander refuses an unsupported image format BEFORE any network request (bytes arm)", async () => {
    // Proves the wired `remoteUnderstander.understand` runs `bytesForSource`'s "bytes" arm and
    // feeds the real bytes into `resolveWireMime`: unrecognised bytes are refused before
    // `remoteProvider.describe` would ever be reached, so this stays hermetic with no fetch
    // injected and no network access.
    const database = db();
    const candidate = candidateFor("image");
    createGrant(database, {
      itemId: candidate.itemId,
      modality: "image",
      modelVendor: "anthropic",
      nowMs: Date.now(),
    });
    const deps = buildMediaPassDeps({
      db: database,
      roots: [],
      enabled: true,
      capabilityDisabled: false,
      scratchDir: "/scratch",
      remoteVlm: "anthropic",
      remoteVlmVendorEnabled: true,
    });
    const understander = deps.gate.remoteFor?.(candidate);
    await expect(
      understander?.understand({ kind: "bytes", bytes: new Uint8Array([1, 2, 3, 4]), mime: null }),
    ).rejects.toThrow(/JPEG|PNG|WebP|GIF/);
  });

  test("a granted understander reads a local path source via bytesForSource's path arm, still hermetically", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-mm-remote-img-"));
    try {
      const filePath = join(dir, "img.bin");
      writeFileSync(filePath, new Uint8Array([1, 2, 3, 4])); // not a real image signature
      const database = db();
      const candidate = candidateFor("image");
      createGrant(database, {
        itemId: candidate.itemId,
        modality: "image",
        modelVendor: "anthropic",
        nowMs: Date.now(),
      });
      const deps = buildMediaPassDeps({
        db: database,
        roots: [],
        enabled: true,
        capabilityDisabled: false,
        scratchDir: "/scratch",
        remoteVlm: "anthropic",
        remoteVlmVendorEnabled: true,
      });
      const understander = deps.gate.remoteFor?.(candidate);
      await expect(understander?.understand({ kind: "path", path: filePath })).rejects.toThrow(
        /JPEG|PNG|WebP|GIF/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
