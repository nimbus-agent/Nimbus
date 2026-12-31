import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sqlDepsReaders } from "../agents/_lib/deps-queries.ts";
import { incidentsLane } from "../agents/_lib/excellence-queries.ts";
import { replayIncident } from "../audit/incident-replay.ts";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { optimizeQueryPlanner } from "../db/writable-pragmas.ts";
import { readEvidence } from "../debt/debt-evidence.ts";
import { listQueuedDrafts, SCRIBE_DIR } from "../incident-update/scribe.ts";
import { draftIncidentUpdate } from "../incident-update/update-draft.ts";
import {
  proveRecordForRetry,
  pushIncidentForItem,
  selectRecordPushCandidates,
} from "../oncall-push/push-record-selector.ts";
import { markSynced, serviceConfig } from "./__fixtures__/index-writers.ts";
import { buildRecord } from "./__fixtures__/record-builder.ts";
import { readOpenCascadeSet } from "./cascade-read.ts";
import { readHandoffRecords } from "./handoff-records.ts";
import { incidentIdFor, resolveIncidentRef } from "./incident-id.ts";
import { mintIncidentLink } from "./incident-link-mint.ts";
import {
  getById,
  getByTriggerItem,
  listRecords,
  upsertIncidentRecord,
  versionJson,
  versionsOf,
} from "./incident-store.ts";
import { investigateRecord } from "./investigate.ts";
import { concurrentLane } from "./lanes/concurrent.ts";
import { OUTAGE_RECORDS } from "./outage-records.ts";
import { deriveProposals } from "./proposals.ts";
import {
  input as proposalInput,
  record as proposalRecord,
  putApp,
  SHA,
  withDeploy,
} from "./testing/proposals.test-helpers.ts";
import { readTimeline } from "./timeline-read.ts";

/**
 * A threat's record (I75) is no outage. Each reader below must answer for a database that holds only a threat's record
 * what it answers for one that holds none. The same record of an ordinary source is the control: there the answer must
 * be another one, or the test could not fail.
 */

const NOW = 100 * 86_400_000;
const OPENED = NOW - 3_600_000;
const SERVICE = "payment-service";
const PAGE = "pagerduty:PD1";

type Source = "none" | "sentry" | "guardduty";
type World = { readonly db: Database; readonly itemId: string; readonly recordId: string };

const dbs: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function store(db: Database, record: ReturnType<typeof buildRecord>): void {
  upsertIncidentRecord(db, {
    record,
    markdown: "text",
    recordSha256: record.trigger.itemId,
    citedServices: [record.trigger.service],
    nowMs: NOW,
  });
}

/** The ids are the same in every world, so that only the source can make a difference. */
function world(source: Source, openedAtMs: number | null = OPENED): World {
  const db = createMemoryIndexDb();
  dbs.push(db);
  const itemId = "any:1";
  if (source !== "none") {
    const record = buildRecord({
      itemId,
      service: source as "sentry",
      type: source === "sentry" ? "error_issue" : "threat",
      title: "Stolen key",
      severity: "critical",
      openedAtMs,
      boundService: SERVICE,
    });
    const deployment = { id: "deployment:1" };
    const pr = { id: "github:1" };
    store(db, { ...record, change: { ...record.change, deployment, pr } } as typeof record);
  }
  return { db, itemId, recordId: incidentIdFor(itemId) };
}

/** What a reader answers or refuses. */
function answer(read: (w: World) => unknown, w: World): unknown {
  try {
    return { answered: read(w) };
  } catch (e) {
    return { refused: String(e) };
  }
}

function withPage(w: World): string {
  store(w.db, buildRecord({ itemId: PAGE, openedAtMs: OPENED, boundService: SERVICE }));
  return incidentIdFor(PAGE);
}

function executedProposal(w: World): void {
  w.db.run(
    `INSERT INTO incident_proposal (id, record_id, record_version, kind, tool_id, input_json, evidence_json,
       confidence, reversibility, status, created_at_ms, expires_at_ms, updated_at_ms)
     VALUES ('prp_0000000000000001', ?, 1, 'repeat', 'aws_ec2_instance_stop', '{"instanceId":"i-1"}', '{}', NULL,
       'reversible', 'executed', 1, 2, 1)`,
    [w.recordId],
  );
}

const onCall = {
  sources: ["sentry", "guardduty"],
  severities: new Set(["critical"]),
  nowMs: NOW,
  serviceConfig: () => ({ pagerdutyServices: [] }),
};
const deps = (w: World) => sqlDepsReaders(w.db, { projectRepos: {} });
const intact = { audit: () => ({ ok: true }), egress: () => ({ ok: true }) } as never;

const READERS: readonly (readonly [string, (w: World) => unknown, (number | null)?])[] = [
  ["the store by id", (w) => getById(w.db, w.recordId)],
  ["the store by item", (w) => getByTriggerItem(w.db, w.itemId)],
  ["the store's list", (w) => listRecords(w.db, { limit: 10 })],
  [
    "the store's list by source",
    (w) => [
      ...listRecords(w.db, { limit: 10, source: "guardduty" }),
      ...listRecords(w.db, { limit: 10, source: "sentry" }),
    ],
  ],
  ["the store's versions", (w) => versionsOf(w.db, w.recordId)],
  ["the store's version", (w) => versionJson(w.db, w.recordId, 1)],
  ["an id somebody typed", (w) => resolveIncidentRef(w.db, w.recordId)],
  ["an item id somebody typed", (w) => resolveIncidentRef(w.db, w.itemId)],
  ["a link of an action", (w) => mintIncidentLink(w.db, w.recordId)],
  ["the timeline", (w) => readTimeline(w.db, w.recordId)],
  ["the replay", (w) => replayIncident(w.db, w.recordId, intact)],
  ["the cascade", (w) => readOpenCascadeSet(w.db)],
  [
    "the shift handoff",
    (w) =>
      readHandoffRecords(w.db, {
        fromMs: NOW - 86_400_000,
        toMs: NOW,
        nowMs: NOW,
        serviceIds: null,
      }),
  ],
  [
    "concurrent records",
    (w) => concurrentLane(w.db, { triggerItemId: PAGE, boundService: "other", openedAtMs: OPENED }),
  ],
  [
    "what else is open",
    (w) => {
      const recordId = withPage(w);
      return investigateRecord(w.db, { recordId, nowMs: NOW, serviceConfigs: null })?.relatedOpen;
    },
  ],
  ["the dependency report", (w) => deps(w).incidentRecords(SERVICE)],
  ["the dependency report without a time", (w) => deps(w).undatedIncident(SERVICE), null],
  ["the dependency report on any record", (w) => deps(w).hasAnyIncidentRecord()],
  [
    "the scorecard",
    (w) => {
      markSynced(w.db, "sentry", NOW);
      return incidentsLane(w.db, [
        serviceConfig({ pagerdutyServices: [], jsmAlertTags: [], dataModels: [] }),
      ]);
    },
  ],
  ["technical debt", (w) => readEvidence(w.db, NOW, 30)],
  [
    "a repeat of what helped",
    (w) => {
      executedProposal(w);
      return deriveProposals(w.db, proposalInput(proposalRecord({}, SERVICE)));
    },
  ],
  [
    "a rollback that helped before",
    (w) => {
      executedProposal(w);
      w.db.run(
        `UPDATE incident_proposal SET kind = 'rollback_deploy', tool_id = 'argocd_app_rollback', input_json = '{"name":"pay-app","id":1}'`,
      );
      putApp(w.db, "pay-app", [
        { id: 2, revision: SHA },
        { id: 1, revision: "0000000000" },
      ]);
      const deployed = { ...withDeploy(), binding: proposalRecord({}, SERVICE).binding };
      return deriveProposals(w.db, proposalInput(deployed)).drafts.map((x) => x.evidence);
    },
  ],
  [
    "queued update drafts",
    (w) => {
      const dir = mkdtempSync(join(tmpdir(), "nimbus-outage-records-"));
      dirs.push(dir);
      mkdirSync(join(dir, SCRIBE_DIR), { recursive: true });
      writeFileSync(join(dir, SCRIBE_DIR, `${w.recordId}.v1.json`), '{"queuedAtMs":1}');
      return listQueuedDrafts(w.db, dir);
    },
  ],
  [
    "an update draft",
    (w) => draftIncidentUpdate(w.db, w.recordId, { audience: "internal", nowMs: NOW } as never),
  ],
  [
    "the on-call push",
    (w) =>
      selectRecordPushCandidates(w.db, { ...onCall, enabledAtMs: 0, alreadyPushed: () => false }),
  ],
  ["a push that is tried again", (w) => proveRecordForRetry(w.db, w.itemId, onCall)],
  ["the brief of a push", (w) => pushIncidentForItem(w.db, w.itemId)],
];

describe("a threat's record is as good as none for", () => {
  test.each(READERS.map((r) => [...r] as const))("%s", (_name, read, openedAtMs = OPENED) => {
    const none = answer(read, world("none"));
    expect(answer(read, world("guardduty", openedAtMs))).toEqual(none);
    expect(answer(read, world("sentry", openedAtMs))).not.toEqual(none);
  });
});

test("nothing is proposed for a threat's record", () => {
  const { db } = world("none");
  const page = withDeploy();
  const threat = {
    ...page,
    trigger: { ...page.trigger, service: "guardduty", type: "threat" },
  } as const;
  expect(deriveProposals(db, proposalInput(page)).unavailable).not.toEqual([]);
  expect(deriveProposals(db, proposalInput(threat))).toEqual({ drafts: [], unavailable: [] });
});

describe("the rows without threats", () => {
  const plan = (db: Database, sql: string): string =>
    (db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
      .map((r) => r.detail)
      .join("\n");
  const QUERIES = [
    ["SELECT title FROM # WHERE id = 'x'", "sqlite_autoindex_incident_record_1 (id=?)"],
    [
      "SELECT title FROM # WHERE trigger_item_id = 'x'",
      "sqlite_autoindex_incident_record_2 (trigger_item_id=?)",
    ],
    [
      "SELECT id FROM # WHERE status = 'open' ORDER BY opened_at_ms DESC, id ASC LIMIT 5",
      "incident_record_open (status=?)",
    ],
    [
      "SELECT id FROM # WHERE service = 's' ORDER BY opened_at_ms DESC, id ASC LIMIT 5",
      "incident_record_service (service=?)",
    ],
    ["SELECT id FROM # ORDER BY opened_at_ms DESC, id ASC LIMIT 5", "incident_record_opened"],
  ] as const;

  test.each(
    QUERIES.flatMap(([sql, index]) => [[sql, index, 0] as const, [sql, index, 300] as const]),
  )("are read by the table's own index: %s (%s, %d records)", (sql, index, records) => {
    const { db } = world("sentry");
    for (let i = 0; i < records; i += 1) {
      store(db, buildRecord({ itemId: `pagerduty:P${String(i)}`, openedAtMs: OPENED - i }));
    }
    if (records > 0) optimizeQueryPlanner(db);
    const reads = ["SEARCH", "SCAN"].map((how) => `${how} incident_record USING INDEX ${index}`);
    expect(reads).toContain(plan(db, sql.replace("#", OUTAGE_RECORDS)));
  });
});
