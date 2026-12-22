// Phase 12 slice 8 (W9): a `filesystem:dependency` item keeps its past versions in `item_history`. Driven through the
// real filesystem sync, so the test also proves its upserts reach the history writer (`upsertIndexedItem`).

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "../connectors/connector-sync-test-helpers.ts";
import { createFilesystemV2Syncable } from "../connectors/filesystem-v2-sync.ts";
import { specFor } from "./item-history-keys.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeManifest(dir: string, deps: Record<string, string>): void {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: deps }));
}

async function syncRoot(db: Database, dir: string): Promise<void> {
  await createFilesystemV2Syncable({
    roots: [
      {
        path: dir,
        gitAware: false,
        codeIndex: false,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: [],
      },
    ],
  }).sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
}

type Row = { key: string; old_value: string | null; new_value: string | null };

function historyRows(db: Database): Row[] {
  return db
    .query(
      `SELECT key, old_value, new_value FROM item_history
        WHERE service = 'filesystem' AND type = 'dependency' ORDER BY id`,
    )
    .all() as Row[];
}

describe("filesystem:dependency item history (W9)", () => {
  test("the spec tracks version only, with no born key and modified_at not a change clock", () => {
    const s = specFor("filesystem", "dependency");
    expect(s?.keys.map((k) => k.key)).toEqual(["version"]);
    expect(s?.born).toBeNull();
    expect(s?.modifiedAtTracksChange).toBe(false);
  });

  test("first sight writes __created; an unchanged re-sync writes nothing; a bump writes one version row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-dep-history-"));
    dirs.push(dir);
    const db = createMemoryIndexDb();
    writeManifest(dir, { lodash: "^4.17.20" });
    await syncRoot(db, dir);
    expect(historyRows(db)).toEqual([{ key: "__created", old_value: null, new_value: null }]);

    await syncRoot(db, dir);
    expect(historyRows(db)).toHaveLength(1);

    writeManifest(dir, { lodash: "^4.17.21" });
    await syncRoot(db, dir);
    const rows = historyRows(db);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({ key: "version", old_value: "^4.17.20", new_value: "^4.17.21" });
  });
});
