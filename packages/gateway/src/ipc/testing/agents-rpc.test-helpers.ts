import { Database } from "bun:sqlite";
import { mock } from "bun:test";
import type { SynthesisRunner } from "../../agents/_lib/synthesis-llm.ts";
import { LocalIndex } from "../../index/local-index.ts";

export function makeCtx(db: Database, extras?: { runner?: SynthesisRunner; configDir?: string }) {
  return {
    db,
    notify: mock(() => {}),
    ...extras,
  };
}

export function freshDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}
