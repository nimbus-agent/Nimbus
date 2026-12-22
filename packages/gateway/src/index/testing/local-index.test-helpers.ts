import { Database } from "bun:sqlite";
import type { NimbusItem } from "@nimbus-dev/sdk";
import { LocalIndex } from "../local-index.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function makeIndex(options?: ConstructorParameters<typeof LocalIndex>[1]): LocalIndex {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return new LocalIndex(db, options);
}

export function makeItem(overrides: Partial<NimbusItem> = {}): NimbusItem {
  return {
    id: "item-1",
    service: "test-svc",
    itemType: "file",
    name: "Test Item",
    ...overrides,
  };
}
