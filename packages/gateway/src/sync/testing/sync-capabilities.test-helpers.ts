import { Database } from "bun:sqlite";
import { LocalIndex } from "../../index/local-index.ts";
import type { SyncCapabilityDeps } from "../sync-capabilities.ts";

export function deps(entries: Record<string, string>): SyncCapabilityDeps {
  const asked: string[] = [];
  const vault = {
    get: (key: string) => {
      asked.push(key);
      return Promise.resolve(entries[key] ?? null);
    },
  } as unknown as SyncCapabilityDeps["vault"];
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return { vault, db, depth: "full", asked } as SyncCapabilityDeps & {
    asked: string[];
  };
}
