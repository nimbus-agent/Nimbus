import { Database } from "bun:sqlite";
import { beforeEach } from "bun:test";
import type { OwnershipBrief } from "../../agents/_lib/ownership-types.ts";
import { FLEET_SUBJECTS_V63_SQL } from "../../index/fleet-subjects-v63-sql.ts";
import { FLEET_V60_SQL } from "../../index/fleet-v60-sql.ts";
import type { FleetJobDigest } from "../fleet-digest-types.ts";
import { FleetStore } from "../fleet-store.ts";

/** The findings of one `ownership` brief, the agent a sweep of paths runs. */
export function ownershipFindings(owners: readonly string[], filesCovered = 40): string {
  const brief: OwnershipBrief = {
    kind: "ownership",
    agentVersion: 1,
    generatedAt: 0,
    latencyMs: 0,
    gaps: [],
    query: { path: "a.ts", service: null, itemUrl: null },
    target: {
      kind: "source_file",
      displayPath: "a.ts",
      owners: owners.map((id) => ({ externalId: id, label: id, share: 1, resolved: true })),
      ownerCount: owners.length,
      ownersAboveFloor: owners.length,
      truncated: false,
    },
    parentDirectory: null,
    service: null,
    codeowners: null,
    coverage: {
      lastPassAt: null,
      lastDurationMs: 0,
      rootsTotal: 1,
      rootsCovered: 1,
      rootsWithRemote: 1,
      filesCovered,
      filesExcluded: 0,
      servicesBound: 0,
      ownersEmitted: 5,
      entitiesReaped: 0,
    },
  };
  return JSON.stringify(brief);
}

/** The state and hooks each file's "buildFleetDigest assembles the job union" block starts with. Call it once, first in the block. */
export function setupFleetJobUnion() {
  let db: Database;

  let store: FleetStore;

  beforeEach(() => {
    db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    db.exec(FLEET_V60_SQL);
    for (const stmt of FLEET_SUBJECTS_V63_SQL) db.exec(stmt);
    store = new FleetStore(db);
  });

  const ghostBase = { agentVersion: 1, generatedAt: 0, latencyMs: 0, gaps: [] };

  function ghostFindings(peerIds: string[]): string {
    return JSON.stringify({
      ...ghostBase,
      kind: "ghost",
      query: { file: "a.ts" },
      startEntityId: null,
      findings: peerIds.map((p) => ({
        peerId: p,
        expert: null,
        rank: "medium",
        context: [],
        suggestedContact: "",
      })),
    });
  }

  function catchupFindings(): string {
    return JSON.stringify({
      ...ghostBase,
      kind: "catchup",
      query: { sinceMs: 0 },
      selfPersonId: null,
      involvement: {
        ownedServices: [],
        activeRepos: [],
        incidentServices: [],
        collaboratorPersonIds: [],
      },
      sections: [],
    });
  }

  /**
   * Opens its own run per call, following `fleet-store.test.ts`'s `insertBrief` shape — sharing
   * one `runId` across a whole test added an extra `fleet_run` row that broke a neighbouring test
   * earlier in this plan.
   */
  function insertBrief(b: {
    jobId: string;
    subjectKey?: string;
    agentMethod: string;
    createdAt: number;
    findings?: string;
    findingsJson?: string;
    markdown?: string;
  }): void {
    const runId = store.openRun({
      startedAt: b.createdAt,
      hostPower: "ac",
      hostIdleMs: 0,
      hostSource: "measured",
      remoteCallBudget: 0,
    });
    store.recordBrief({
      runId,
      jobId: b.jobId,
      subjectKey: b.subjectKey ?? b.jobId,
      agentMethod: b.agentMethod,
      briefMarkdown: b.markdown ?? "x",
      findingsJson: b.findings ?? b.findingsJson ?? "{}",
      synthesisJson: null,
      createdAt: b.createdAt,
      expiresAt: b.createdAt + 86_400_000,
    });
  }

  return {
    get store() {
      return store;
    },
    ghostFindings,
    catchupFindings,
    insertBrief,
  };
}

/**
 * Base job for the populated-render tests below, so each test overrides only the fields it
 * cares about rather than restating all thirteen every time.
 */
export function baseJob(overrides: Partial<FleetJobDigest> = {}): FleetJobDigest {
  return {
    jobId: "j1",
    agentMethod: "agents.ghost",
    configured: true,
    status: "changed",
    minDelta: 1,
    currentBriefId: "c",
    currentCreatedAt: 0,
    predecessorBriefId: "p",
    predecessorCreatedAt: 0,
    comparisonSpanMs: 0,
    metrics: {},
    metricsSuppressed: 0,
    keysAppeared: [],
    keysResolved: [],
    ...overrides,
  };
}
