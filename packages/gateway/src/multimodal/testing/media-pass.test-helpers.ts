import { Database } from "bun:sqlite";
import { beforeEach } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { MediaCloudDeps, MediaPassDeps } from "../media-pass.ts";

/** A harmless default: bearerFor/fetchFn are never invoked by a purely-local candidate set. */
export function cloudDeps(over: Partial<MediaCloudDeps> = {}): MediaCloudDeps {
  return {
    bearerFor: async () => "test-token",
    fetchFn: async () => new Response("stub-body"),
    appendEgress: () => ({ rowHash: "h" }),
    sleep: async () => undefined,
    ...over,
  };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupMediaPassTests() {
  let db: Database;

  let root: string;

  function addMediaFile(name: string): string {
    const p = join(root, name);
    writeFileSync(p, "x");
    upsertIndexedItem(db, {
      service: "filesystem",
      type: "media_av",
      externalId: p,
      title: name,
      bodyPreview: "",
      modifiedAt: 1000,
      syncedAt: 1000,
      metadata: { path: p, sizeBytes: 1, mediaKind: "av" },
    });
    return p;
  }

  /**
   * Seeds a Drive-style cloud item: no `path` in metadata (so `sourcePath` resolves null, the cloud
   * arm's own trigger), and `mimeType` set so `google_drive`'s mime-keyed discovery arm admits it.
   * `sizeBytes` omitted means `mediaSourceBytes` returns null — `priceRun` must report that as
   * UNKNOWN, never as free.
   */
  function addDriveItem(
    externalId: string,
    opts: { readonly modality?: "image" | "av"; readonly sizeBytes?: number } = {},
  ): void {
    const modality = opts.modality ?? "image";
    upsertIndexedItem(db, {
      service: "google_drive",
      type: "file",
      externalId,
      title: `${externalId}`,
      bodyPreview: "",
      modifiedAt: 1000,
      syncedAt: 1000,
      metadata: {
        mimeType: modality === "image" ? "image/png" : "video/mp4",
        // Drive's `size` is a STRING (the v3 API serialises int64 as one) — see
        // `media-source-registry.ts`'s `SOURCE_BYTES_KEY`.
        ...(opts.sizeBytes === undefined ? {} : { size: String(opts.sizeBytes) }),
      },
    });
  }

  /**
   * A OneDrive item: the cloud arm that must RESOLVE its byte URL before fetching it. `size` is left
   * out unless given, so the artifact's size reads as unknown.
   */
  function addOneDriveItem(
    externalId: string,
    opts: { readonly modality?: "image" | "av" } = {},
  ): void {
    const modality = opts.modality ?? "image";
    upsertIndexedItem(db, {
      service: "onedrive",
      type: "file",
      externalId,
      title: `${externalId}`,
      bodyPreview: "",
      modifiedAt: 1000,
      syncedAt: 1000,
      metadata: { mimeType: modality === "image" ? "image/jpeg" : "video/mp4" },
    });
  }

  function deps(over: Partial<MediaPassDeps> = {}): MediaPassDeps {
    return {
      db,
      roots: [root],
      limit: 100,
      maxBytes: 1_000_000,
      nowMs: () => 5000,
      passId: "default",
      gate: {
        enabled: true,
        capabilityDisabled: false,
        understanderFor: () => ({
          isLocal: true,
          model: "whisper-base",
          isAvailable: async () => true,
          understand: async () => ({ text: "transcript" }),
        }),
        gpu: { acquire: async () => () => undefined, touch: () => undefined },
      },
      // A local-only pass never reaches the cloud arm, so this budget is deliberately generous
      // (never the trigger) unless a test overrides it — the cloud tests below always do.
      fetchBudgetBytes: Number.MAX_SAFE_INTEGER,
      cloudBytes: cloudDeps(),
      ...over,
    };
  }

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    root = mkdtempSync(join(tmpdir(), "nimbus-pass-"));
  });

  return {
    get db() {
      return db;
    },
    get root() {
      return root;
    },
    addMediaFile,
    addDriveItem,
    addOneDriveItem,
    deps,
  };
}
