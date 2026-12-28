import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceTypesFor } from "../sources/source-kinds.ts";
import type { ConsolidatorLlm } from "./glossary-consolidate.ts";
import { rebuildGlossary, runGlossaryPass } from "./glossary-extract.ts";
import {
  computeTermStats,
  getTerm,
  listAllKeys,
  upsertAgentTerm,
  upsertManualTerm,
} from "./glossary-store.ts";
import {
  OPTS,
  PASS_OPTS,
  setupGlossaryExtractTests,
} from "./testing/glossary-extract.test-helpers.ts";

const scene = setupGlossaryExtractTests();
const { seedTermItems } = scene;

test("a pass upserts authored terms from config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-glossary-pass-"));
  writeFileSync(
    join(dir, "nimbus.toml"),
    '[glossary.terms]\nCDR = "Our append-only audit row."\n',
    "utf8",
  );

  await runGlossaryPass(scene.db, { ...PASS_OPTS, configDir: dir });

  const t = getTerm(scene.db, "cdr");
  expect(t?.status).toBe("consolidated");
  expect(t?.definitionSource).toBe("manual");
});

test("a rebuild restores authored terms from config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-glossary-pass-"));
  writeFileSync(join(dir, "nimbus.toml"), '[glossary.terms]\nCDR = "Authored."\n', "utf8");
  await runGlossaryPass(scene.db, { ...PASS_OPTS, configDir: dir });
  expect(getTerm(scene.db, "cdr")?.definitionSource).toBe("manual");

  const summary = await rebuildGlossary(scene.db, { ...PASS_OPTS, configDir: dir });

  const t = getTerm(scene.db, "cdr");
  expect(t?.definitionSource).toBe("manual");
  expect(t?.definition).toBe("Authored.");
  expect(summary.manualAdded).toBe(1);
});

test("a rebuild with an unreadable config and existing authored rows refuses to truncate", async () => {
  // No `configDir` => `readManualConfig` returns `{ loaded: false }`.
  // `applyManualTerms`'s own `loaded:false` fail-safe only protects a pass
  // that never truncates (`runGlossaryPass`); `rebuildGlossary` truncates
  // FIRST and then calls it, so without this guard the row below would be
  // hard-deleted in the same committed transaction, with nothing left to
  // restore it on a later pass.
  upsertManualTerm(scene.db, {
    termKey: "cdr",
    displayTerm: "CDR",
    definition: "Authored.",
    synonyms: [],
    nearMisses: [],
    stats: {
      docFreq: 0,
      serviceSpread: 0,
      firstSeenAt: 0,
      lastSeenAt: 0,
      topSources: [],
      contributingTypes: [],
    },
    score: 0,
    nowMs: 1,
  });

  await expect(rebuildGlossary(scene.db, PASS_OPTS)).rejects.toThrow(
    "cannot rebuild: nimbus.toml is unreadable and authored terms would be lost",
  );

  // Not merely present — untouched by the truncation the guard prevented.
  expect(getTerm(scene.db, "cdr")?.definitionSource).toBe("manual");
  expect(getTerm(scene.db, "cdr")?.definition).toBe("Authored.");
});

test("a rebuild whose pre-pass fails does not commit the truncation", async () => {
  // This is the ATOMICITY assertion, and it is the only honest way to make
  // one here. Sampling a second connection before and after `rebuildGlossary`
  // proves nothing: both reads land after the call is awaited, so they return
  // the same value whether or not the transaction exists. Forcing the pre-pass
  // to throw is what actually distinguishes the two implementations — with the
  // wrapper, the truncation rolls back; without it, the rows are gone.
  //
  // Mechanism: a DB-level trigger firing on projectTerm's INSERT into `item`,
  // matching the atomicity tests in glossary-manual.test.ts,
  // glossary-reconcile.test.ts and this same file ("consolidation is atomic").
  // Chosen over the brief's suggested `ALTER TABLE item RENAME TO
  // item_stashed`: that would fail from deep inside `dbRun`'s generic "no such
  // table: item" error the moment ANY write touches `item` — not specifically
  // from `projectTerm`'s own INSERT — and it requires renaming the table back
  // by hand on every path out of the test, including a thrown assertion. The
  // trigger is the precise, already-proven tool: it fires exactly on the
  // authoring pre-pass's `item` INSERT, after `upsertManualTerm`'s row write
  // has already happened, which is the exact "already-applied first write"
  // window the sibling tests target, and `DROP TRIGGER` cleans up
  // unconditionally right after the `expect(...).rejects` settles.
  const dir = mkdtempSync(join(tmpdir(), "nimbus-glossary-pass-"));
  writeFileSync(join(dir, "nimbus.toml"), '[glossary.terms]\nCDR = "Authored."\n', "utf8");
  await runGlossaryPass(scene.db, { ...PASS_OPTS, configDir: dir });
  const before = listAllKeys(scene.db).length;
  expect(before).toBeGreaterThan(0);

  scene.db.run(
    `CREATE TRIGGER simulated_crash_before_project
     BEFORE INSERT ON item
     WHEN NEW.type = 'glossary_term'
     BEGIN SELECT RAISE(ABORT, 'simulated crash before projectTerm'); END`,
  );

  await expect(rebuildGlossary(scene.db, { ...PASS_OPTS, configDir: dir })).rejects.toThrow();

  scene.db.run("DROP TRIGGER simulated_crash_before_project");
  expect(listAllKeys(scene.db)).toHaveLength(before);
});

test("a pass with no configDir touches no authored rows", async () => {
  // Tests and degraded boots pass no configDir; that must be inert, not a
  // desired-state wipe.
  upsertManualTerm(scene.db, {
    termKey: "cdr",
    displayTerm: "CDR",
    definition: "Authored.",
    synonyms: [],
    nearMisses: [],
    stats: {
      docFreq: 0,
      serviceSpread: 0,
      firstSeenAt: 0,
      lastSeenAt: 0,
      topSources: [],
      contributingTypes: [],
    },
    score: 0,
    nowMs: 1,
  });
  await runGlossaryPass(scene.db, PASS_OPTS);
  expect(getTerm(scene.db, "cdr")?.status).toBe("consolidated");
});

test("a rebuild keeps an owner-accepted agent term", async () => {
  upsertAgentTerm(scene.db, {
    termKey: "wal",
    displayTerm: "WAL",
    definition: "agent def",
    synonyms: [],
    captureId: "cap_1",
    stats: computeTermStats(scene.db, "wal", sourceTypesFor("glossary")),
    score: 0,
    nowMs: 10,
  });
  await rebuildGlossary(scene.db, { ...PASS_OPTS });
  const t = getTerm(scene.db, "wal");
  expect(t?.definitionSource).toBe("agent");
  expect(t?.definition).toBe("agent def");
});

function acceptAgentTermDuring(response: Record<string, unknown>): ConsolidatorLlm {
  return {
    generateJson: async () => {
      // A capture for the same key is accepted while this term's model call is in flight.
      upsertAgentTerm(scene.db, {
        termKey: "cdr",
        displayTerm: "CDR",
        definition: "agent def",
        synonyms: [],
        captureId: "cap_1",
        stats: computeTermStats(scene.db, "cdr", sourceTypesFor("glossary")),
        score: 0,
        nowMs: 5000,
      });
      return JSON.stringify(response);
    },
  };
}

test("a capture accepted mid-consolidation is neither overwritten, projected nor counted", async () => {
  seedTermItems(3, "the CDR pipeline runs nightly");
  const out = await runGlossaryPass(scene.db, {
    ...OPTS,
    llm: acceptAgentTermDuring({ isDomainTerm: true, definition: "mined def" }),
  });

  expect(out.consolidated).toBe(0);
  const t = getTerm(scene.db, "cdr");
  expect(t?.definitionSource).toBe("agent");
  expect(t?.definition).toBe("agent def");
  expect(scene.db.query("SELECT * FROM item WHERE type = 'glossary_term'").all()).toHaveLength(0);
});

test("a capture accepted mid-veto is not vetoed and no veto is reported", async () => {
  seedTermItems(3, "the CDR pipeline runs nightly");
  const out = await runGlossaryPass(scene.db, {
    ...OPTS,
    llm: acceptAgentTermDuring({ isDomainTerm: false }),
  });

  expect(out.vetoed).toBe(0);
  expect(getTerm(scene.db, "cdr")?.status).toBe("consolidated");
  expect(getTerm(scene.db, "cdr")?.definitionSource).toBe("agent");
});
