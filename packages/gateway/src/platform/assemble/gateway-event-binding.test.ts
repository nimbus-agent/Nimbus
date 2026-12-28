import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { freshEgressDb, readAssembleFamily } from "../../../test/helpers/security-invariants.ts";
import { appendEgressEntry } from "../../egress/egress-ledger.ts";
import type { EgressEntry } from "../../egress/egress-record.ts";
import { emitGatewayEvent, setGatewayEventBroadcast } from "../../ipc/gateway-events.ts";
import { bindGatewayEventStreams } from "./gateway-event-binding.ts";

function entry(timestamp: number): EgressEntry {
  return {
    timestamp,
    sourceType: "task",
    sourceId: "s1",
    destination: "email",
    method: "email.send",
    payloadSummary: "{}",
    hitlStatus: "approved",
    resultStatus: "authorized",
  };
}

interface Timer {
  fn: () => void;
  cleared: boolean;
}

let db: Database;
let timers: Timer[];
let seen: Array<{ method: string; params: Record<string, unknown> }>;
let unbind: () => void;

const feedOpts = {
  setTimer: (fn: () => void): unknown => {
    const t: Timer = { fn, cleared: false };
    timers.push(t);
    return t;
  },
  clearTimer: (h: unknown): void => {
    (h as Timer).cleared = true;
  },
};

function fire(): void {
  const t = timers.find((x) => !x.cleared);
  if (t === undefined) return;
  t.cleared = true;
  t.fn();
}

const ipc = {
  broadcast: (method: string, params: Record<string, unknown>): void => {
    seen.push({ method, params });
  },
};

beforeEach(() => {
  db = freshEgressDb();
  timers = [];
  seen = [];
  unbind = () => undefined;
});
afterEach(() => {
  unbind();
  setGatewayEventBroadcast(undefined);
  db.close();
});

describe("bindGatewayEventStreams", () => {
  test("binding wires the gateway.event broadcast and the egress feed", () => {
    unbind = bindGatewayEventStreams(ipc, db, feedOpts);

    emitGatewayEvent("incident.finding", { opened: 1, cleared: 0 });
    expect(seen.map((s) => s.method)).toEqual(["gateway.event"]);

    appendEgressEntry(db, entry(100));
    fire();
    expect(seen).toHaveLength(2);
    const last = seen[1];
    expect(last?.method).toBe("gateway.event");
    const p = last?.params as { kind: string; ts: number; payload: Record<string, unknown> };
    expect(p.kind).toBe("egress.appended");
    expect(typeof p.ts).toBe("number");
    expect(p.payload).toEqual({ headId: 1, rowCount: 1 });
  });

  test("the returned unbind stops further ticks", () => {
    unbind = bindGatewayEventStreams(ipc, db, feedOpts);
    appendEgressEntry(db, entry(100));
    unbind();
    unbind = () => undefined;
    fire();
    appendEgressEntry(db, entry(101));
    fire();
    expect(seen.filter((s) => s.params["kind"] === "egress.appended")).toHaveLength(0);
  });

  test("assemble.ts binds through bindGatewayEventStreams and puts its unbind on the stop list", async () => {
    const src = (await readFile(join(import.meta.dir, "..", "assemble.ts"), "utf8")).replaceAll(
      "\r\n",
      "\n",
    );
    expect(src).toContain("sidecarStops.push(bindGatewayEventStreams(ipc, db));");
    const callers = Object.entries(await readAssembleFamily()).filter(([, text]) =>
      text.includes("setGatewayEventBroadcast("),
    );
    expect(callers.map(([rel]) => rel)).toEqual([
      "packages/gateway/src/platform/assemble/gateway-event-binding.ts",
    ]);
  });
});
