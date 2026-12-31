import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeDeployment } from "../incident/__fixtures__/index-writers.ts";
import { writePagerdutyIncident } from "../incident/__fixtures__/trigger-writers.ts";
import { causeOf, setCause } from "../incident/cause-store.ts";
import type { IncidentRecordV1 } from "../incident/incident-record-types.ts";
import { getByTriggerItem } from "../incident/incident-store.ts";
import { dispatchIncidentRpc } from "./incident-rpc.ts";
import { dispatchPostmortemRpc } from "./postmortem-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { dbs, NOW, resolver, rpcError, setup } from "./testing/incident-rpc.test-helpers.ts";

const MIN = 60_000;
const OPEN = NOW - 30 * MIN;

let s: ReturnType<typeof setup>;
let itemId: string;
let recordId: string;
let last: string;
beforeEach(async () => {
  s = setup();
  const at = (minute: number, letter: string): string =>
    writeDeployment(s.db, resolver, {
      startedAtMs: OPEN + minute * MIN,
      sha: letter.repeat(40),
      runId: String(minute),
    });
  at(-600, "a");
  at(-25, "b");
  last = at(-10, "c");
  await incident("resolved");
  // Undone afterwards: the block shows the older one first, the list does not.
  at(10, "a");
});
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

async function incident(status: "resolved" | "triggered", title = "Checkout down"): Promise<void> {
  const event = { id: "PC1", openedAtMs: OPEN, priority: "P1", title };
  writePagerdutyIncident(s.db, event, resolver);
  itemId = writePagerdutyIncident(
    s.db,
    status === "resolved" ? { ...event, status, resolvedAtMs: OPEN + 20 * MIN } : event,
    resolver,
  );
  await s.engine.assembleNow(itemId);
  recordId = getByTriggerItem(s.db, itemId)?.id ?? "";
}

const ctx = () => ({ db: s.db, engine: s.engine, dependsOn: () => new Map(), now: () => NOW });

async function set(cause: unknown, over: object = {}, kind: ClientKind = "cli"): Promise<unknown> {
  const params = { id: itemId, version: 1, cause, ...over };
  const out = await dispatchIncidentRpc("incident.causeSet", params, ctx(), { kind });
  if (out.kind === "miss") throw new Error("miss");
  return out.value;
}

type Draft = {
  candidates: { deploymentId: string }[] | null;
  mark: unknown;
  markdown: string;
  version: number;
};
async function draft(): Promise<Draft> {
  const out = await dispatchPostmortemRpc(
    "incident.postmortem",
    { id: itemId },
    { db: s.db, now: () => NOW, serviceConfigs: undefined, runner: () => undefined },
    { kind: "cli", clientId: "c" },
    undefined,
  );
  if (out.kind === "miss") throw new Error("miss");
  return out.value as Draft;
}

const audited = (): unknown[] =>
  (
    s.db
      .query("SELECT hitl_status, action_json FROM audit_log WHERE action_type = ? ORDER BY id")
      .all("incident.cause.set") as { hitl_status: string; action_json: string }[]
  ).map((r) => [r.hitl_status, JSON.parse(r.action_json)]);

/** The record as if stored without what `change` replaces. */
function rewrite(change: (r: IncidentRecordV1) => unknown): void {
  const json = getByTriggerItem(s.db, itemId)?.record_json ?? "null";
  s.db.run("UPDATE incident_record SET record_json = ? WHERE id = ?", [
    JSON.stringify(change(JSON.parse(json) as IncidentRecordV1)),
    recordId,
  ]);
}

describe("incident.causeSet", () => {
  test("stores the mark, replaces it and removes it, each time with one line in the audit log", async () => {
    const mark = { verdict: "deployment", deploymentId: last, recordVersion: 1, decidedAtMs: NOW };
    expect(await set({ deploymentId: last })).toEqual({ recordId, mark });
    expect(causeOf(s.db, recordId)).toMatchObject(mark);
    const none = { verdict: "none", recordVersion: 1, decidedAtMs: NOW };
    expect(await set("none")).toEqual({ recordId, mark: none });
    expect(await set("unsure")).toEqual({ recordId, mark: null });
    expect(causeOf(s.db, recordId)).toBeNull();
    expect(await set("unsure")).toEqual({ recordId, mark: null });
    expect(audited()).toEqual([
      ["not_required", { recordId, version: 1, verdict: "deployment", deploymentId: last }],
      ["not_required", { recordId, version: 1, verdict: "none" }],
      ["not_required", { recordId, version: 1, verdict: "removed" }],
    ]);
  });

  const REFUSED: [string, unknown, object, string][] = [
    ["a deployment that is not listed", { deploymentId: "argocd:x" }, {}, "ERR_CAUSE_NOT_LISTED"],
    ["an older version", "none", { version: 7 }, "ERR_INCIDENT_CHANGED"],
    ["an unknown record", "none", { id: "pagerduty:NO" }, "ERR_INCIDENT_NOT_FOUND"],
    ["no cause", undefined, {}, "cause must be"],
    ["an unknown word", "maybe", {}, "cause must be"],
    ["a list", [], {}, "cause must be"],
    ["an empty id", { deploymentId: "" }, {}, "cause must be"],
    ["another key in the cause", { deploymentId: "x", why: 1 }, {}, "cause must be"],
    ["another key", "none", { note: "x" }, 'unknown parameter "note"'],
    ["a version in words", "none", { version: "1" }, "version must be a positive integer"],
    ["version 0", "none", { version: 0 }, "version must be a positive integer"],
  ];
  test.each(REFUSED)("refuses %s and stores nothing", async (_name, cause, over, words) => {
    const e = await rpcError(set(cause, over));
    expect(e.rpcCode).toBe(-32602);
    expect(e.message).toContain(words);
    expect(causeOf(s.db, recordId)).toBeNull();
    expect(audited()).toEqual([]);
  });

  test("is the owner's: every other kind of client is refused", async () => {
    for (const kind of ["editor", "mcp", "http", "unknown"] as const) {
      const e = await rpcError(set("none", {}, kind));
      expect(e.message).toContain("ERR_INCIDENT_FORBIDDEN_CLIENT");
    }
    expect(causeOf(s.db, recordId)).toBeNull();
    expect(await set("none", {}, "ui")).toMatchObject({ recordId });
  });

  test("not while the incident is open", async () => {
    await incident("triggered", "Again");
    const { version } = getByTriggerItem(s.db, itemId) ?? { version: 0 };
    const e = await rpcError(set("none", { version }));
    expect(e.message).toContain("ERR_POSTMORTEM_NOT_RESOLVED");
  });

  test("with an empty list or none at all only a removal works", async () => {
    const mark = { verdict: "none", recordVersion: 1, decidedAtMs: 1 } as const;
    const empty = { items: [], ownTotal: 0, dependencyTotal: 0 };
    const lists: ((r: IncidentRecordV1) => unknown)[] = [
      (r) => ({ ...r, change: { ...r.change, candidates: empty } }),
      // From before the list, and the settings cannot be read.
      (r) => ({ ...r, change: { ...r.change, candidates: undefined } }),
      (r) => ({ ...r, binding: { ...r.binding, service: null } }),
    ];
    for (const change of lists) {
      setCause(s.db, recordId, mark);
      rewrite(change);
      expect((await rpcError(set("none"))).message).toContain("ERR_CAUSE_NO_CANDIDATES");
      const named = await rpcError(set({ deploymentId: last }));
      expect(named.message).toContain("ERR_CAUSE_NOT_LISTED");
      expect(causeOf(s.db, recordId)).toEqual(mark);
      expect(await set("unsure")).toEqual({ recordId, mark: null });
    }
  });

  test("when the audit log cannot be written the mark is not stored either", async () => {
    s.db.run(
      "CREATE TRIGGER no_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    await expect(set("none")).rejects.toThrow("full");
    expect(causeOf(s.db, recordId)).toBeNull();
  });
});

describe("the draft's answer", () => {
  test("lists what can be marked, in the list's own order whatever was undone or marked", async () => {
    const first = await draft();
    expect(first.version).toBe(1);
    expect(first.mark).toBeNull();
    expect(first.candidates).toEqual([
      {
        deploymentId: last,
        title: expect.any(String),
        service: "payment-service",
        group: "own",
        minutesBefore: 10,
        undoneAfterwards: true,
      },
      expect.objectContaining({ minutesBefore: 25 }),
    ]);
    await set({ deploymentId: first.candidates?.[1]?.deploymentId });
    const second = await draft();
    expect(second.candidates).toEqual(first.candidates);
    expect(second.mark).toMatchObject({ verdict: "deployment", olderVersion: false });
    expect(second.markdown).toContain("### Confirmed by you");
  });

  test("is null when there is no list, and still carries the mark", async () => {
    await set("none");
    rewrite((r) => ({ ...r, change: { ...r.change, candidates: undefined } }));
    expect(await draft()).toMatchObject({ candidates: null, mark: { verdict: "none" } });
    rewrite((r) => ({ ...r, binding: { ...r.binding, service: null } }));
    expect(await draft()).toMatchObject({ candidates: null, mark: null });
  });
});

describe("incident.causes", () => {
  const ask = async (params: unknown): Promise<unknown> => {
    const out = await dispatchIncidentRpc("incident.causes", params, ctx(), { kind: "cli" });
    return out.kind === "miss" ? "miss" : out.value;
  };

  test("answers with the marks of the period", async () => {
    await set({ deploymentId: last });
    const one = { closed: 1, byTruth: { marked: { known: 1, was: { last: 1 } } } };
    expect(await ask({})).toMatchObject(one);
    expect(await ask({ sinceDays: 1 })).toMatchObject(one);
  });

  test("takes a number of days and nothing else", async () => {
    for (const sinceDays of [0, 3_651, 1.5, "7"]) {
      const e = await rpcError(ask({ sinceDays }));
      expect(e.message).toBe("incident.causes: sinceDays must be an integer 1..3650");
    }
    expect((await rpcError(ask({ since: 7 }))).message).toContain('unknown parameter "since"');
  });
});
