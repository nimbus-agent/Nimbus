import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { rebuildDecisions, runDecisionPass } from "../decisions/decision-extract.ts";
import { rebuildGlossary, runGlossaryPass } from "../glossary/glossary-extract.ts";
import { OPTS } from "../glossary/testing/glossary-extract.test-helpers.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { runPremortemPass } from "../premortem/premortem-pass.ts";
import { BUILTIN_SOURCE_MAPPING } from "./source-mapping.ts";

/**
 * A connector signed in to today brings items older than everything the passes have read. Each pass
 * must read them once: by their arrival, not by their own time.
 */

let db: Database;
let nowMs: number;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  nowMs = 1_000_000;
});

function nextMs(): number {
  nowMs += 1_000;
  return nowMs;
}

function put(service: string, id: string, modifiedAt: number, syncedAt = 1): void {
  upsertIndexedItem(db, {
    service,
    type: "message",
    externalId: id,
    title: "We decided to move the CDR pipeline to Postgres.",
    bodyPreview: "We decided to move the CDR pipeline to Postgres.",
    modifiedAt,
    syncedAt,
  });
}

const decisions = () => ({
  nowMs: nextMs(),
  useLlm: false,
  maxLlmCalls: 0,
  retryCooldownMs: 1_000,
  mapping: BUILTIN_SOURCE_MAPPING,
});
const glossary = () => ({
  ...OPTS,
  nowMs: nextMs(),
  maxNewTermsPerPass: 0,
  mapping: BUILTIN_SOURCE_MAPPING,
});

const PASSES = [
  {
    name: "decisions",
    run: () => runDecisionPass(db, decisions()),
    rebuild: () => rebuildDecisions(db, decisions()),
  },
  {
    name: "glossary",
    run: () => runGlossaryPass(db, glossary()),
    rebuild: () => rebuildGlossary(db, glossary()),
  },
] as const;

describe.each(PASSES)("the $name pass", ({ run, rebuild }) => {
  test("reads an item that arrives late with an old time, once", async () => {
    put("slack", "s1", 900_000);
    expect((await run()).scanned).toBe(1);
    put("discord", "d1", 10);
    expect((await run()).scanned).toBe(1);
    expect((await run()).scanned).toBe(0);
  });

  test("does not read an unchanged item again after a re-sync", async () => {
    put("slack", "s1", 900_000);
    await run();
    put("slack", "s1", 900_000, 2);
    expect((await run()).scanned).toBe(0);
  });

  test("a rebuild after a finished pass reads everything again", async () => {
    put("slack", "s1", 900_000);
    put("discord", "d1", 10);
    await run();
    expect((await rebuild()).scanned).toBe(2);
  });
});

test("the pre-mortem pass reads a closed epic that arrives late with an old time, once", async () => {
  const epic = (id: string, modifiedAt: number) =>
    upsertIndexedItem(db, {
      service: "jira",
      type: "issue",
      externalId: id,
      title: id,
      bodyPreview: "Stripe capped us",
      modifiedAt,
      syncedAt: 1,
      metadata: { meta_v: 1, status_category: "done", issue_type: "Epic" },
    });
  const run = () =>
    runPremortemPass(db, {
      nowMs: nextMs(),
      maxLlmCalls: 5,
      llm: { complete: async () => JSON.stringify({ themes: [] }) },
    });
  epic("A-1", 900_000);
  expect((await run()).scanned).toBe(1);
  epic("B-1", 10);
  expect((await run()).scanned).toBe(1);
  expect((await run()).scanned).toBe(0);
});
