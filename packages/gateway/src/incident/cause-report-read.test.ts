import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { dbTransaction } from "../db/write.ts";
import { buildCandidate } from "./__fixtures__/candidates.ts";
import { buildRecord } from "./__fixtures__/record-builder.ts";
import { readCauseReport } from "./cause-report-read.ts";
import { setCause } from "./cause-store.ts";
import type { CandidateList, IncidentRecordV1 } from "./incident-record-types.ts";
import { upsertIncidentRecord } from "./incident-store.ts";
import type { RecordSource } from "./threat-sources.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 30);
const LIST: CandidateList = {
  items: [buildCandidate("last", 5), buildCandidate("older", 20)],
  ownTotal: 2,
  dependencyTotal: 0,
};

let db: Database;
beforeEach(() => {
  db = createMemoryIndexDb();
});
afterEach(() => db.close());

type Over = {
  readonly service?: RecordSource;
  readonly status?: "open" | "closed";
  readonly daysAgo?: number;
  readonly list?: CandidateList | null;
  readonly boundService?: string | null;
};
function put(id: string, over: Over = {}): string {
  const { service = "pagerduty", status = "closed", daysAgo = 1, list = LIST } = over;
  const openedAtMs = NOW - daysAgo * DAY;
  const base = buildRecord({
    itemId: `${service}:${id}`,
    service,
    openedAtMs,
    boundService: over.boundService === undefined ? "pay" : over.boundService,
  });
  const record: IncidentRecordV1 = {
    ...base,
    trigger: {
      ...base.trigger,
      status,
      closed: {
        ms: status === "closed" ? openedAtMs + 3_600_000 : null,
        basis: base.trigger.closed.basis,
      },
    },
    change: { ...base.change, ...(list === null ? {} : { candidates: list }) },
  };
  return upsertIncidentRecord(db, {
    record,
    markdown: "",
    recordSha256: id,
    citedServices: [service],
    nowMs: NOW,
  }).recordId;
}
const read = (sinceDays = 365) => readCauseReport(db, { sinceDays, nowMs: NOW, configs: null });

test("counts every closed record of the period once, and says what it could not use", async () => {
  const marked = put("1");
  setCause(db, marked, {
    verdict: "deployment",
    deploymentId: "deployment:last",
    recordVersion: 1,
    decidedAtMs: NOW,
  });
  put("2", { list: { items: [], ownTotal: 0, dependencyTotal: 0 } });
  put("3", { boundService: null });
  put("4", { list: null });
  const broken = put("5");
  db.run("UPDATE incident_record SET record_json = '{' WHERE id = ?", [broken]);
  put("6", { status: "open" });
  put("7", { daysAgo: 400 });
  put("8", { service: "guardduty" });
  const got = await read();
  expect(got).toMatchObject({
    truncated: false,
    closed: 5,
    notRead: 1,
    withoutCandidates: 2,
    unavailable: 1,
    workedOutNow: 0,
    byTruth: { marked: { known: 1, comparable: 1, was: { last: 1 } } },
  });
  expect((await read(3650)).closed).toBe(6);
});

test("an empty index", async () => {
  expect(await read()).toMatchObject({ closed: 0, byTruth: { marked: { known: 0, rules: null } } });
});

test("reads the 2,000 newest and says that there are more", async () => {
  dbTransaction(db, () => {
    for (let i = 0; i < 2_001; i += 1) put(String(i), { list: { ...LIST, items: [] } });
  });
  expect(await read()).toMatchObject({ truncated: true, closed: 2_000 });
}, 30_000);
