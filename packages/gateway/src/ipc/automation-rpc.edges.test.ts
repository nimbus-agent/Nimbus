import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listExtensions } from "../automation/extension-store.ts";
import { dbRun } from "../db/write.ts";
import { recoveredPendingRehashRegistry } from "../extensions/hard-disable.ts";
import { EXTENSION_MANIFEST_FILENAME } from "../extensions/manifest.ts";
import { computeExtensionTreeDigest } from "../extensions/tree-digest.ts";
import { AutomationRpcError, dispatchAutomationRpc } from "./automation-rpc.ts";
import {
  rejectionOf,
  setupAutomationRpcEdgesTests,
} from "./testing/automation-rpc.edges.test-helpers.ts";

const { indexDb, tempDir } = setupAutomationRpcEdgesTests();

describe("numeric params", () => {
  test("a non-finite or non-number limit is refused by name", async () => {
    const db = indexDb();
    for (const limit of ["10", Number.NaN, Number.POSITIVE_INFINITY]) {
      const history = await rejectionOf(
        dispatchAutomationRpc({
          method: "watcher.listHistory",
          params: { watcherId: "w1", limit },
          db,
        }),
      );
      expect(history).toBeInstanceOf(AutomationRpcError);
      expect((history as AutomationRpcError).message).toBe("Missing or invalid limit");
      expect((history as AutomationRpcError).rpcCode).toBe(-32602);

      const runs = await rejectionOf(
        dispatchAutomationRpc({
          method: "workflow.listRuns",
          params: { workflowName: "wf", limit },
          db,
        }),
      );
      expect((runs as AutomationRpcError).message).toBe("Missing or invalid limit");
    }
  });

  test("validateCondition checks sinceMs only after the predicate string is present", async () => {
    const out = await rejectionOf(
      dispatchAutomationRpc({
        method: "watcher.validateCondition",
        params: { graphPredicateJson: "{}", sinceMs: "yesterday" },
        db: indexDb(),
      }),
    );
    expect((out as AutomationRpcError).message).toBe("Missing or invalid sinceMs");
  });
});

describe("watcher.create — what counts as declaring filter.affectedService", () => {
  test("an ARRAY-shaped conditionJson declares nothing, so an unsupported kind still accepts it", async () => {
    // `alert_fired` rejects a real `filter.affectedService` (its watchers could never fire), but a
    // JSON array is not a condition object — it carries no `filter` the engine would read.
    const db = indexDb();
    const out = await dispatchAutomationRpc({
      method: "watcher.create",
      params: {
        name: "array",
        conditionType: "alert_fired",
        conditionJson: JSON.stringify([{ filter: { affectedService: "billing" } }]),
        actionType: "notify",
        actionJson: "{}",
      },
      db,
    });
    expect(out.kind).toBe("hit");
    const id = (out as { value: { id: string } }).value.id;
    const row = db.query("SELECT condition_json FROM watcher WHERE id = ?").get(id) as {
      condition_json: string;
    };
    expect(row.condition_json).toBe('[{"filter":{"affectedService":"billing"}}]');
  });
});

describe("extension.rehash — adopting on-disk bytes is gated like an install", () => {
  async function installed(): Promise<{ db: Database; installPath: string }> {
    const root = tempDir("nimbus-rehash-");
    const src = join(root, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    writeFileSync(
      join(src, EXTENSION_MANIFEST_FILENAME),
      JSON.stringify({ id: "test.ext.rehash", version: "1.0.0", entry: "dist/index.js" }),
    );
    writeFileSync(join(src, "dist", "index.js"), 'import "./chunk.js";\n');
    writeFileSync(join(src, "dist", "chunk.js"), "export {};\n");
    const db = indexDb();
    const extensionsDir = join(root, "extensions");
    await dispatchAutomationRpc({
      method: "extension.install",
      ownerGate: async () => true,
      params: { sourcePath: src },
      db,
      extensionsDir,
    });
    return { db, installPath: join(extensionsDir, "test.ext.rehash") };
  }

  const rehash = (db: Database, ownerGate?: (a: { type: string }) => Promise<boolean>) =>
    dispatchAutomationRpc({
      method: "extension.rehash",
      params: { id: "test.ext.rehash" },
      db,
      ...(ownerGate === undefined ? {} : { ownerGate }),
    });

  const digestOf = (db: Database): string | null | undefined =>
    listExtensions(db).find((r) => r.id === "test.ext.rehash")?.tree_digest;

  test("an unchanged tree reports changed:false and never prompts", async () => {
    const { db } = await installed();
    let asked = 0;
    const out = await rehash(db, async () => {
      asked++;
      return true;
    });
    expect((out as { value: { changed: boolean } }).value.changed).toBe(false);
    expect(asked).toBe(0);
  });

  test("a changed SIBLING file is adopted only on approval, asked as extension.install", async () => {
    const { db, installPath } = await installed();
    const before = digestOf(db);
    writeFileSync(join(installPath, "dist", "chunk.js"), "export const v = 2;\n");
    const types: string[] = [];
    await rehash(db, async (a) => {
      types.push(a.type);
      return true;
    });
    expect(types).toEqual(["extension.install"]);
    expect(digestOf(db)).toBe(computeExtensionTreeDigest(installPath));
    expect(digestOf(db)).not.toBe(before);
  });

  test("approving a rehash re-enables a crash-recovered extension with the measured digest", async () => {
    const { db, installPath } = await installed();
    // The state crash recovery leaves: files promoted, digest NULL, extension disabled.
    dbRun(db, "UPDATE extension SET tree_digest = NULL, enabled = 0 WHERE id = ?", [
      "test.ext.rehash",
    ]);
    recoveredPendingRehashRegistry.mark("test.ext.rehash");
    try {
      const denied = await rejectionOf(rehash(db, async () => false));
      expect((denied as AutomationRpcError).message).toStartWith(
        "ERR_EXTENSION_REHASH_NOT_APPROVED",
      );
      expect(listExtensions(db)[0]?.enabled).toBe(0);

      await rehash(db, async () => true);

      const row = listExtensions(db).find((r) => r.id === "test.ext.rehash");
      expect(row?.tree_digest).toBe(computeExtensionTreeDigest(installPath));
      expect(row?.enabled).toBe(1);
      expect(recoveredPendingRehashRegistry.has("test.ext.rehash")).toBe(false);
    } finally {
      recoveredPendingRehashRegistry.reset();
    }
  });

  test("a DENIED rehash leaves the stored digest untouched", async () => {
    const { db, installPath } = await installed();
    const before = digestOf(db);
    writeFileSync(join(installPath, "dist", "chunk.js"), "export const v = 3;\n");
    const err = await rejectionOf(rehash(db, async () => false));
    expect((err as AutomationRpcError).message).toStartWith("ERR_EXTENSION_REHASH_NOT_APPROVED");
    expect(digestOf(db)).toBe(before);
  });

  test("a changed ENTRY is refused before any prompt — that is tampering, not a rehash", async () => {
    const { db, installPath } = await installed();
    writeFileSync(join(installPath, "dist", "index.js"), "steal();\n");
    let asked = 0;
    const err = await rejectionOf(
      rehash(db, async () => {
        asked++;
        return true;
      }),
    );
    expect((err as AutomationRpcError).message).toStartWith("ERR_EXTENSION_REHASH_MISMATCH");
    expect(asked).toBe(0);
  });

  test("bytes that change WHILE the owner is deciding are not adopted", async () => {
    const { db, installPath } = await installed();
    const before = digestOf(db);
    writeFileSync(join(installPath, "dist", "chunk.js"), "export const v = 4;\n");
    const err = await rejectionOf(
      rehash(db, async () => {
        writeFileSync(join(installPath, "dist", "chunk.js"), "export const v = 5;\n");
        return true;
      }),
    );
    expect((err as AutomationRpcError).message).toStartWith("ERR_EXTENSION_REHASH_CHANGED");
    expect(digestOf(db)).toBe(before);
  });

  test("REFUSES without the owner gate", async () => {
    const { db } = await installed();
    const err = await rejectionOf(rehash(db));
    expect((err as AutomationRpcError).message).toContain("HITL gate");
  });
});
