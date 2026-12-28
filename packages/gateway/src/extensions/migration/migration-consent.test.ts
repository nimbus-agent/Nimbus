import { describe, expect, test } from "bun:test";
import type { ContinuityEntry } from "../continuity/continuity-table.ts";
import type { ReachRunner } from "../extension-reach.ts";
import type { ExtensionManifest } from "../manifest.ts";
import { buildConsentPayload } from "./migration-consent.ts";
import type { MigrationRow } from "./migration-store.ts";

const entry = {
  legacyServiceId: "readwise",
  extensionId: "com.example.readwise",
  publisherKey: Buffer.alloc(32, 7).toString("base64"),
  expectedPermissions: { network: ["readwise.io"], read: [], write: [] },
  credentials: { TOKEN: "readwise.token" },
  itemTypes: ["highlight"],
} as unknown as ContinuityEntry;

const sandbox: ReachRunner = {
  canConfine: () => null,
  capabilities: () => ({ hostFiltering: true }) as never,
} as unknown as ReachRunner;

const row = { id: "m1" } as MigrationRow;

describe("buildConsentPayload", () => {
  test("names the service, the publisher fingerprint and the credential names, never a Vault key", () => {
    const payload = buildConsentPayload(
      row,
      entry,
      { id: entry.extensionId, version: "1.0.0" } as ExtensionManifest,
      sandbox,
      null,
      { fromRenderer: true },
    );
    expect(payload.publisher.id).toBe("unsigned");
    expect(payload.summary).toContain("readwise moved out of the built-in set");
    expect(payload.summary).toContain("TOKEN");
    expect(JSON.stringify(payload)).not.toContain("readwise.token");
    expect(payload.fromRenderer).toBe(true);
    expect(payload).not.toHaveProperty("sandbox");
  });

  test("says that sync stays paused when the sandbox cannot confine the extension", () => {
    const payload = buildConsentPayload(
      row,
      { ...entry, displayName: "Readwise" },
      {
        id: entry.extensionId,
        version: "1.0.0",
        publisher: { id: "nimbus", key: entry.publisherKey },
      } as ExtensionManifest,
      sandbox,
      "no network filter here",
      { fromRenderer: false },
    );
    expect(payload.publisher.id).toBe("nimbus");
    expect(payload.sandbox).toBe(
      "sync will stay paused until the sandbox is fixed: no network filter here",
    );
    expect(payload.readTools).toContain("Readwise's live read tools");
  });
});
