// `connectorWriteRowByActionType` (Phase 12 slice 5, T5): the ONE row an action type names, whatever its
// transport, or a throw when the type names none or several. `connectorWriteByActionType` keeps its
// write-transport-only meaning.
import { describe, expect, test } from "bun:test";

import {
  connectorWriteByActionType,
  connectorWriteRowByActionType,
} from "./connector-write-registry.ts";
import { CONNECTOR_WRITE_ROWS } from "./connector-writes/index.ts";

describe("connectorWriteRowByActionType", () => {
  test("a mesh row is found by its type, which the write-only lookup does not see", () => {
    const row = connectorWriteRowByActionType("semgrep.finding.triage");
    expect(row.toolId).toBe("semgrep_finding_triage");
    expect(row.transport).toBe("mesh");
    expect(connectorWriteByActionType("semgrep.finding.triage")).toBeUndefined();
  });

  test("a write-transport row is found too", () => {
    const w = CONNECTOR_WRITE_ROWS.find((r) => r.transport === "write");
    if (w === undefined) throw new Error("no write-transport row");
    expect(connectorWriteRowByActionType(w.actionType)).toBe(w);
  });

  test("a type that names no row throws", () => {
    expect(() => connectorWriteRowByActionType("semgrep.finding.delete")).toThrow(/no row/);
    expect(() => connectorWriteRowByActionType("toString")).toThrow(/no row/);
  });

  test("a type that names several rows throws (the Slack pair)", () => {
    expect(CONNECTOR_WRITE_ROWS.filter((r) => r.actionType === "slack.message.post")).toHaveLength(
      2,
    );
    expect(() => connectorWriteRowByActionType("slack.message.post")).toThrow(/2 rows/);
  });

  test("every other type resolves to exactly its own row", () => {
    const counts = new Map<string, number>();
    for (const r of CONNECTOR_WRITE_ROWS)
      counts.set(r.actionType, (counts.get(r.actionType) ?? 0) + 1);
    for (const r of CONNECTOR_WRITE_ROWS) {
      if (counts.get(r.actionType) === 1)
        expect(connectorWriteRowByActionType(r.actionType)).toBe(r);
    }
  });
});
