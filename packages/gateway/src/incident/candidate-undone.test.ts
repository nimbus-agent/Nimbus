import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import {
  configMap,
  HOUR,
  resolverFor,
  SHA,
  serviceConfig,
  T0,
  writeDeployment,
  writeMergedPr,
} from "./__fixtures__/index-writers.ts";
import { revertsRead, undoneOf } from "./candidate-undone.ts";
import type { ChangeCandidate } from "./incident-record-types.ts";
import { candidatesOf } from "./lanes/candidates.ts";
import {
  claimProposal,
  claimUndo,
  finishProposal,
  finishUndo,
  type ProposalDraft,
  syncProposals,
} from "./proposal-store.ts";

const MIN = 60_000;
const OPEN = T0 + HOUR;
const cfg = serviceConfig();
const resolver = resolverFor(cfg);
const OLD_SHA = "b".repeat(40);

let db: Database;
let id: string;
beforeEach(() => {
  db = createMemoryIndexDb();
  id = deploy(10, { sha: SHA });
});
afterEach(() => db.close());

function deploy(minute: number, over: Parameters<typeof writeDeployment>[2] = {}): string {
  return writeDeployment(db, resolver, {
    startedAtMs: T0 + minute * MIN,
    runId: `run${String(minute)}`,
    ...over,
  });
}

function candidate(): ChangeCandidate {
  const input = { cfg, configs: configMap(cfg), triggerItemId: "x", openedAtMs: OPEN };
  const found = candidatesOf(db, input).list.items.find((c) => c.deployment.id === id);
  if (found === undefined) throw new Error("no candidate");
  return found;
}
/** With one search for each deployment, and out of one reading of all reverts: the same answer. */
const undone = () => {
  const found = undoneOf(db, candidate());
  expect(undoneOf(db, candidate(), revertsRead(db, T0))).toEqual(found);
  return found;
};

describe("a rollback that Nimbus ran", () => {
  const draft = (evidence: unknown = { items: [id, "argocd:pay"] }): ProposalDraft => ({
    id: "prp_0000000000000001",
    kind: "rollback_deploy",
    toolId: "argocd_app_rollback",
    input: { name: "pay", id: 1 },
    evidence,
    reversibility: "reversible",
  });

  function offered(d: ProposalDraft): void {
    syncProposals(db, {
      recordId: "pagerduty:P1",
      version: 1,
      drafts: [d],
      nowMs: T0,
      revive: true,
    });
  }
  function run(status: "executed" | "failed", minute = 70, d = draft()): void {
    offered(d);
    const at = T0 + minute * MIN;
    expect(claimProposal(db, d.id, "act_1", at)).toEqual({ ok: true });
    finishProposal(db, d.id, status, at);
  }

  test("is named with its time", () => {
    run("executed");
    expect(undone()).toEqual([
      { by: "nimbus_rollback", atMs: T0 + 70 * MIN, proposalId: draft().id },
    ]);
  });

  test("not while it is only offered, nor when it failed", () => {
    offered(draft());
    expect(undone()).toEqual([]);
    run("failed");
    expect(undone()).toEqual([]);
  });

  test("not once it was itself undone; an undo that failed changes neither that nor its time", () => {
    run("executed");
    expect(claimUndo(db, "act_1", T0 + 80 * MIN)).toBe(true);
    finishUndo(db, "act_1", "retry", T0 + 81 * MIN);
    expect(undone()).toMatchObject([{ atMs: T0 + 70 * MIN }]);
    expect(claimUndo(db, "act_1", T0 + 82 * MIN)).toBe(true);
    finishUndo(db, "act_1", "undone", T0 + 83 * MIN);
    expect(undone()).toEqual([]);
  });

  test("not one of another deployment, and damaged evidence names none", () => {
    run("executed", 70, draft({ items: ["deployment:other", id] }));
    expect(undone()).toEqual([]);
    db.run("UPDATE incident_proposal SET evidence_json = '{broken'");
    expect(undone()).toEqual([]);
  });

  test("not one that ran before this deployment started", () => {
    run("executed", 5);
    expect(undone()).toEqual([]);
  });
});

describe("an earlier commit deployed again", () => {
  test("is named, the first time it happened, also under a cut commit", () => {
    deploy(-300, { sha: OLD_SHA });
    const back = deploy(90, { sha: OLD_SHA.slice(0, 8) });
    deploy(95, { sha: OLD_SHA });
    expect(undone()).toEqual([
      {
        by: "redeployment",
        atMs: T0 + 90 * MIN,
        deploymentId: back,
        title: expect.any(String),
        url: null,
      },
    ]);
  });

  test.each<[string, () => void]>([
    ["a new commit", () => deploy(90, { sha: "d".repeat(40) })],
    ["the same commit again", () => deploy(90, { sha: SHA })],
    ["another environment", () => deploy(90, { sha: OLD_SHA, environment: "staging" })],
    ["another service", () => deploy(90, { sha: OLD_SHA, service: "ledger" })],
    [
      "one that did not succeed",
      () => {
        const again = deploy(90, { sha: OLD_SHA });
        db.run("UPDATE deployment_items SET conclusion = 'failure' WHERE id = ?", [again]);
      },
    ],
  ])("not by %s", (_name, act) => {
    deploy(-300, { sha: OLD_SHA });
    act();
    expect(undone()).toEqual([]);
  });

  test("not by a commit that had failed before: it was never there", () => {
    const attempt = deploy(-300, { sha: OLD_SHA });
    db.run("UPDATE deployment_items SET conclusion = 'failure' WHERE id = ?", [attempt]);
    deploy(90, { sha: OLD_SHA });
    expect(undone()).toEqual([]);
  });

  test("the same commit twice before it, then again after it, undoes nothing", () => {
    deploy(-300, { sha: SHA });
    deploy(90, { sha: SHA });
    expect(undone()).toEqual([]);
  });
});

describe("a merged revert", () => {
  const TITLE = "Mitigate payment latency";
  const revert = (minute: number, over: Parameters<typeof writeMergedPr>[2] = {}): string =>
    writeMergedPr(db, resolver, {
      number: 502,
      title: `Revert "${TITLE}"`,
      sha: "e".repeat(40),
      mergedAtMs: T0 + minute * MIN,
      ...over,
    });

  beforeEach(() => {
    writeMergedPr(db, resolver, { title: TITLE });
  });

  test("of its pull request is named", () => {
    const prId = revert(80);
    expect(undone()).toEqual([
      {
        by: "revert",
        atMs: T0 + 80 * MIN,
        prId,
        title: `Revert "${TITLE}"`,
        url: null,
      },
    ]);
  });

  test.each<[string, Parameters<typeof revert>]>([
    ["merged before the start", [5]],
    ["in another repository", [80, { repo: "acme/ledger" }]],
    ["of another title", [80, { title: 'Revert "Mitigate payment latency again"' }]],
    ["that is quoted in a longer title", [80, { title: `Undo: Revert "${TITLE}"` }]],
  ])("not one %s", (_name, args) => {
    revert(...args);
    expect(undone()).toEqual([]);
  });

  test.each(["#501", "501", ""])("a title such as %p names no change", (title) => {
    db.run("UPDATE item SET title = ? WHERE type = 'pr'", [title]);
    revert(80, { title: `Revert "${title}"` });
    expect(undone()).toEqual([]);
  });

  test("a title that was cut names no change", () => {
    const cut = "t".repeat(512);
    db.run("UPDATE item SET title = ? WHERE type = 'pr'", [cut]);
    revert(80, { title: `Revert "${cut}"` });
    expect(undone()).toEqual([]);
  });

  test("damaged metadata of the revert costs only that", () => {
    const prId = revert(80);
    db.run("UPDATE item SET metadata = '{broken' WHERE id = ?", [prId]);
    expect(undone()).toEqual([]);
  });

  test("beside a redeployment, the earlier one comes first", () => {
    deploy(-300, { sha: OLD_SHA });
    revert(80);
    deploy(70, { sha: OLD_SHA });
    expect(undone().map((u) => u.by)).toEqual(["redeployment", "revert"]);
  });
});
