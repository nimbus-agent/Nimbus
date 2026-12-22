import { describe, expect, test } from "bun:test";
import type { History, Model } from "./capture-histories.ts";
import { countGroups } from "./group-counts.ts";
import type { AuditRow, Lifecycle } from "./row-classification.ts";

const WINDOW = { since: 100, until: 200 };

function row(at: number, hitlStatus = "not_required", actionType = "capture.submit"): AuditRow {
  return { id: at, actionType, hitlStatus, actionJson: "{}", timestamp: at };
}

function life(over: Partial<Lifecycle> = {}): Lifecycle {
  return {
    captureId: "",
    kind: "action",
    actionType: undefined,
    outcome: undefined,
    clientLabel: undefined,
    hasLabelSource: false,
    labelSource: undefined,
    connection: undefined,
    ...over,
  };
}

function history(id: string, over: Partial<History> = {}): History {
  return {
    id,
    accepts: [],
    outcomes: [],
    rejects: [],
    expires: [],
    gates: [],
    egress: [],
    ...over,
  };
}

function model(histories: History[], refused: Model["refusedSubmits"] = []): Model {
  return {
    captures: new Map(histories.map((h) => [h.id, h])),
    refusedSubmits: refused,
    unreadable: 0,
  };
}

const proposed = (id: string, label: string | null | undefined, connection?: string): History =>
  history(id, {
    submit: {
      row: row(150),
      life: life({ outcome: "proposed", clientLabel: label, connection }),
    },
  });

describe("countGroups", () => {
  test("orders the unlabelled group first, then by label, then declared before kit", () => {
    const kit = history("k", {
      accepts: [
        {
          row: row(150),
          life: life({ clientLabel: "b", labelSource: "kit", connection: "c2" }),
        },
      ],
      gates: [{ type: "t", hitl: "approved", timestamp: 150, subStep: false, label: "b" }],
    });
    const groups = countGroups(
      model([proposed("1", "b"), kit, proposed("2", "a"), proposed("3", null)]),
      WINDOW,
    );
    expect(groups.map((g) => [g.label, g.labelSource])).toEqual([
      [null, "declared"],
      ["a", "declared"],
      ["b", "declared"],
      ["b", "kit"],
    ]);
    expect(groups[3]).toMatchObject({ approved: 1, connections: 1 });
  });

  test("leaves out a group with nothing inside the window", () => {
    const old = history("old", {
      submit: { row: row(1), life: life({ outcome: "proposed", connection: "c" }) },
      accepts: [{ row: row(2), life: life({ connection: "c" }) }],
      rejects: [row(3)],
      expires: [row(4)],
      outcomes: [{ row: row(5), life: life({ outcome: "executed" }) }],
      gates: [{ type: "t", hitl: "approved", timestamp: 6, subStep: false, label: null }],
    });
    expect(countGroups(model([old]), WINDOW)).toEqual([]);
  });

  test("counts each outcome, and only the dispatches of the write itself", () => {
    const egress = (method: string, resultStatus: string, timestamp = 150) => ({
      id: 1,
      timestamp,
      sourceId: "s",
      method,
      hitlStatus: "approved",
      resultStatus,
    });
    const h = history("h", {
      outcomes: (["rejected", "executed", "failed", "other"] as const).map((outcome) => ({
        row: row(150),
        life: life({ outcome }),
      })),
      expires: [row(150), row(999)],
      gates: [
        { type: "write", hitl: "approved", timestamp: 150, subStep: false, label: undefined },
        { type: "read", hitl: "approved", timestamp: 150, subStep: true, label: undefined },
        { type: "write", hitl: "rejected", timestamp: 150, subStep: false, label: undefined },
      ],
      egress: [
        egress("write", "authorized"),
        egress("write", "blocked"),
        egress("read", "authorized"),
        egress("write", "authorized", 999),
      ],
    });
    expect(countGroups(model([h]), WINDOW)[0]).toMatchObject({
      approved: 1,
      declined: 1,
      executed: 1,
      failed: 1,
      expired: 1,
      dispatches: 1,
    });
  });

  test("a submit that already ended is proposed but not waiting; a note's submit is neither", () => {
    const ended = history("e", {
      submit: { row: row(150), life: life({ outcome: "proposed" }) },
      expires: [row(160)],
    });
    const note = history("n", {
      submit: {
        row: row(150),
        life: life({ kind: "note", outcome: "proposed", connection: "c" }),
      },
    });
    expect(countGroups(model([ended, note]), WINDOW)).toEqual([
      expect.objectContaining({ proposed: 1, waiting: 0, connections: 0 }),
    ]);
  });

  test("counts a refused submit only when it was rejected inside the window", () => {
    const refused = (at: number, hitl: string, connection?: string) => ({
      row: row(at, hitl),
      life: life({ clientLabel: "x", connection }),
    });
    const groups = countGroups(
      model(
        [],
        [
          refused(150, "rejected", "c1"),
          refused(151, "rejected"),
          refused(152, "approved", "c2"),
          refused(999, "rejected", "c3"),
        ],
      ),
      WINDOW,
    );
    expect(groups).toEqual([expect.objectContaining({ refusedAtSubmit: 2, connections: 1 })]);
  });
});
