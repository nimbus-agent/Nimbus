import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../index/local-index.ts";
import { openMigratedDb } from "../index/migrated-db-template.ts";
import { type DiagnosticsRpcContext, dispatchDiagnosticsRpc } from "./diagnostics-rpc.ts";

/**
 * The desktop dashboard reads `index.metrics` through the `IndexMetrics` interface in
 * `packages/ui/src/ipc/types.ts`. Its unit tests feed the component a hand-written object, so a
 * name that matches nothing the gateway sends passed them for months while every connected
 * dashboard crashed. This test reads that interface's field names from the UI source and asks the
 * real handler, over a real migrated index, for each of them.
 */
const UI_TYPES = join(import.meta.dir, "..", "..", "..", "ui", "src", "ipc", "types.ts");

function uiIndexMetricsFields(): string[] {
  const src = readFileSync(UI_TYPES, "utf8");
  const body = /export interface IndexMetrics \{([^}]*)\}/.exec(src)?.[1];
  if (body === undefined) throw new Error(`no IndexMetrics interface in ${UI_TYPES}`);
  // Every member must be a plain `name: number;` line: anything else fails here rather than being
  // skipped, so a new field cannot slip past the check below.
  const members = body
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("//") && !l.startsWith("*") && !l.startsWith("/*"));
  return members.map((l) => {
    const m = /^(?:readonly\s+)?(\w+):\s*number;$/.exec(l);
    if (m === null) throw new Error(`IndexMetrics member is not a plain number field: ${l}`);
    return m[1] as string;
  });
}

describe("index.metrics serves the fields the desktop dashboard reads", () => {
  test("the UI interface names the four dashboard tiles", () => {
    expect(uiIndexMetricsFields()).toHaveLength(4);
  });

  test("every IndexMetrics field is a finite number in the gateway's answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-metrics-contract-"));
    const db = openMigratedDb(join(dir, "nimbus.db"));
    try {
      const ctx: DiagnosticsRpcContext = {
        dataDir: dir,
        configDir: dir,
        consent: { pendingCount: () => 0 } as never,
        gatewayVersion: "0.0.0-test",
        startedAtMs: Date.now(),
        localIndex: new LocalIndex(db),
      };
      const r = await dispatchDiagnosticsRpc("index.metrics", null, ctx);
      expect(r.kind).toBe("hit");
      const value = (r as { value: Record<string, unknown> }).value;
      for (const field of uiIndexMetricsFields()) {
        const v = value[field];
        expect({ field, finite: typeof v === "number" && Number.isFinite(v) }).toEqual({
          field,
          finite: true,
        });
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
