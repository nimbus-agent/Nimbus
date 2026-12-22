import { Database } from "bun:sqlite";
import { ingestClip } from "../../clips/clip-ingest.ts";
import { PairingWindowController } from "../../clips/pairing-window.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";

export function fakeVault(seed: Record<string, string> = {}): NimbusVault {
  const store = new Map(Object.entries(seed));
  return {
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => void store.set(k, v),
    delete: async (k) => void store.delete(k),
    listKeys: async () => [...store.keys()],
  };
}

export function deps() {
  return {
    pairing: new PairingWindowController({ nowMs: () => 1000, genCode: () => "654321" }),
    vault: fakeVault(),
    briefsEnabled: false,
  };
}

export function seededDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

export function seedClip(
  db: Database,
  o: {
    url: string;
    title: string;
    body: string;
    mode: "article" | "selection";
    tags: string[];
    capturedAt: number;
  },
): string {
  return ingestClip(db, {
    url: o.url,
    title: o.title,
    body: o.body,
    mode: o.mode,
    tags: o.tags,
    capturedAt: o.capturedAt,
  }).id;
}
