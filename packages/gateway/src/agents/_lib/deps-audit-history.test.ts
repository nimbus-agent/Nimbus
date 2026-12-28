// Phase 12 slice 8 (W9): `nimbus deps audit-history` assembly over real SQLite: merged PRs, the local manifest's
// version history (written by the real history writer), unlinked roots, slice 7's 7-day incident rule and --service.

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { upsertIndexedItem } from "../../index/item-store.ts";
import {
  bump,
  DAY,
  freshDb,
  incident,
  linkRoot,
  NOW,
  pr,
  service,
} from "./__fixtures__/deps-seed.ts";
import { assembleDepsAuditHistory } from "./deps-audit-history.ts";
import { sqlDepsAuditLocalReaders } from "./deps-audit-queries.ts";
import type { DepsAuditHistory, DepsAuditHistoryResult } from "./deps-audit-types.ts";
import { mergedBotPrsForPackage, sqlDepsReaders } from "./deps-queries.ts";

const ROOT = "/work/pay";

function run(db: Database, pkg = "lodash", svc?: string): DepsAuditHistoryResult {
  return assembleDepsAuditHistory(
    {
      deps: sqlDepsReaders(db, { projectRepos: {} }),
      mergedBumps: (p) => mergedBotPrsForPackage(db, p),
      local: sqlDepsAuditLocalReaders(db),
    },
    { pkg, ...(svc === undefined ? {} : { service: svc }), readAtMs: NOW },
  );
}

function ok(r: DepsAuditHistoryResult): DepsAuditHistory {
  if (!r.ok) throw new Error(r.message);
  return r;
}

/** A merged lodash bump on acme/pay, PR #`n`, merged at `at`. */
function merged(db: Database, n: number, at: number | undefined, to: string, repo = "acme/pay") {
  pr(db, {
    id: `m-${repo}-${n}`,
    repo,
    number: n,
    state: "merged",
    ...(at === undefined ? {} : { mergedAt: at }),
    title: `Bump lodash to ${to}`,
    bumps: [bump({ to, from: "4.0.0" })],
  });
}

/** One sync of the local `package.json` entry for lodash with `version`, observed at `at`. */
function localSync(db: Database, version: string, at: number, root = ROOT): void {
  upsertIndexedItem(db, {
    service: "filesystem",
    type: "dependency",
    externalId: `dep:${root}:package.json:lodash:dependency`,
    title: `lodash@${version}`,
    modifiedAt: at,
    syncedAt: at,
    metadata: {
      packageName: "lodash",
      version,
      kind: "dependency",
      manifestPath: "package.json",
      repoRoot: root,
    },
  });
}

describe("merged PR source", () => {
  test("each merged bump departs at the next merge of the same manifest; the newest has no later bump", () => {
    const db = freshDb();
    service(db, "pay", ["github:acme/pay"]);
    merged(db, 1, NOW - 40 * DAY, "4.1.0");
    merged(db, 2, NOW - 20 * DAY, "4.2.0");
    const h = ok(run(db));
    expect(h.repos).toHaveLength(1);
    const repo = h.repos[0];
    expect(repo?.repoUrn).toBe("github:acme/pay");
    expect(repo?.owningServices).toEqual(["pay"]);
    expect(repo?.versions.map((v) => [v.version, v.source, v.arrivedAtMs, v.departedAtMs])).toEqual(
      [
        ["4.2.0", "merged_pr", NOW - 20 * DAY, null],
        ["4.1.0", "merged_pr", NOW - 40 * DAY, NOW - 20 * DAY],
      ],
    );
    expect(repo?.versions[1]?.spanMs).toBe(20 * DAY);
    expect(repo?.versions[0]?.spanMs).toBeNull();
    expect(repo?.versions[0]?.pr?.number).toBe(2);
    expect(repo?.versions[0]?.incidentsKnown).toBe(true);
  });

  test("another package's bump and a human PR are not shown; a pkg matches per ecosystem (case-folded for npm)", () => {
    const db = freshDb();
    merged(db, 1, NOW - 40 * DAY, "4.1.0");
    pr(db, {
      id: "x",
      number: 9,
      state: "merged",
      mergedAt: NOW - 30 * DAY,
      bumps: [bump({ package: "react" })],
    });
    expect(ok(run(db, "LoDash")).repos[0]?.versions).toHaveLength(1);
    expect(ok(run(db, "left-pad")).repos).toEqual([]);
  });

  test("a merge with no merge time arrives unknown, never ends another version, and is a gap", () => {
    const db = freshDb();
    service(db, "pay", ["github:acme/pay"]);
    merged(db, 1, NOW - 40 * DAY, "4.1.0");
    merged(db, 2, undefined, "4.2.0");
    const h = ok(run(db));
    const versions = h.repos[0]?.versions ?? [];
    expect(versions.map((v) => [v.version, v.arrivedAtMs, v.departedAtMs])).toEqual([
      ["4.1.0", NOW - 40 * DAY, null],
      ["4.2.0", null, null],
    ]);
    expect(versions[1]?.incidentsKnown).toBe(false);
    expect(h.gaps.map((g) => g.code)).toContain("history_no_merged_at");
  });
});

describe("the 7-day incident rule (slice 7's)", () => {
  test("an owning service's incident within 7 days after the arrival counts; one after the window does not", () => {
    const db = freshDb();
    service(db, "pay", ["github:acme/pay"]);
    merged(db, 1, NOW - 40 * DAY, "4.1.0");
    incident(db, "pay", NOW - 38 * DAY, "checkout down");
    incident(db, "pay", NOW - 30 * DAY, "later outage");
    incident(db, "other", NOW - 39 * DAY, "not ours");
    const v = ok(run(db)).repos[0]?.versions[0];
    expect(v?.incidents.map((i) => [i.service, i.title])).toEqual([["pay", "checkout down"]]);
    expect(v?.incidentsKnown).toBe(true);
  });

  test("an undated incident record makes the incidents unknown", () => {
    const db = freshDb();
    service(db, "pay", ["github:acme/pay"]);
    merged(db, 1, NOW - 40 * DAY, "4.1.0");
    incident(db, "pay", null);
    const h = ok(run(db));
    expect(h.repos[0]?.versions[0]?.incidentsKnown).toBe(false);
    expect(h.gaps.map((g) => g.code)).toContain("history_incidents_undated");
  });

  test("no owning service: not checked; a window still open at read time: not yet known", () => {
    const db = freshDb();
    merged(db, 1, NOW - 40 * DAY, "4.1.0");
    expect(ok(run(db)).repos[0]?.versions[0]?.incidentsKnown).toBe(false);
    const db2 = freshDb();
    service(db2, "pay", ["github:acme/pay"]);
    merged(db2, 1, NOW - 2 * DAY, "4.1.0");
    const h = ok(run(db2));
    expect(h.repos[0]?.versions[0]?.incidentsKnown).toBe(false);
    expect(h.gaps.map((g) => g.code)).toContain("history_window_open");
  });
});

describe("local manifest source", () => {
  test("a version change on a linked root is one more version, grouped with the repository's merged PRs", () => {
    const db = freshDb();
    service(db, "pay", ["github:acme/pay"]);
    linkRoot(db, ROOT, "github:acme/pay");
    merged(db, 1, NOW - 40 * DAY, "4.1.0");
    localSync(db, "^4.0.0", NOW - 50 * DAY);
    localSync(db, "^4.1.0", NOW - 39 * DAY);
    const h = ok(run(db));
    expect(h.repos).toHaveLength(1);
    const local = h.repos[0]?.versions.filter((v) => v.source === "local_manifest") ?? [];
    expect(local.map((v) => [v.version, v.from, v.arrivedAtMs, v.departedAtMs, v.ongoing])).toEqual(
      [
        ["^4.1.0", "^4.0.0", NOW - 39 * DAY, null, true],
        ["^4.0.0", null, NOW - 50 * DAY, NOW - 39 * DAY, false],
      ],
    );
    expect(local[0]?.spanMs).toBe(39 * DAY);
    expect(local[0]?.manifestPath).toBe("package.json (dependency)");
    expect(h.repos[0]?.versions.map((v) => v.source)).toEqual([
      "local_manifest",
      "merged_pr",
      "local_manifest",
    ]);
  });

  test("an unlinked root is shown under its own path, with incidents not checked", () => {
    const db = freshDb();
    localSync(db, "^4.0.0", NOW - 50 * DAY, "/work/scratch");
    const h = ok(run(db));
    expect(h.repos[0]?.repoUrn).toBeNull();
    expect(h.repos[0]?.root).toBe("/work/scratch");
    expect(h.repos[0]?.versions[0]?.incidentsKnown).toBe(false);
  });

  test("a delete ends the version; a re-created entry starts again", () => {
    const db = freshDb();
    localSync(db, "^4.0.0", NOW - 50 * DAY);
    const id = db.query("SELECT id, metadata FROM item WHERE type = 'dependency'").get() as {
      id: string;
      metadata: string;
    };
    db.run(
      `INSERT INTO item_history (item_id, service, type, key, old_value, new_value, observed_at_ms)
       VALUES (?, 'filesystem', 'dependency', '__deleted', NULL, NULL, ?),
              (?, 'filesystem', 'dependency', 'version', '^4.0.0', NULL, ?),
              (?, 'filesystem', 'dependency', '__created', NULL, NULL, ?)`,
      [id.id, NOW - 45 * DAY, id.id, NOW - 45 * DAY, id.id, NOW - 44 * DAY],
    );
    localSync(db, "^4.2.0", NOW - 10 * DAY);
    const versions = ok(run(db)).repos[0]?.versions ?? [];
    expect(versions.map((v) => [v.version, v.arrivedAtMs, v.departedAtMs])).toEqual([
      ["^4.2.0", NOW - 10 * DAY, null],
      ["^4.0.0", NOW - 44 * DAY, NOW - 10 * DAY],
      ["^4.0.0", NOW - 50 * DAY, NOW - 45 * DAY],
    ]);
  });
});

describe("--service", () => {
  test("keeps that service's repositories only and drops unlinked roots", () => {
    const db = freshDb();
    service(db, "pay", ["github:acme/pay"]);
    merged(db, 1, NOW - 40 * DAY, "4.1.0");
    merged(db, 2, NOW - 40 * DAY, "4.1.0", "acme/shop");
    localSync(db, "^4.0.0", NOW - 50 * DAY, "/work/scratch");
    const h = ok(run(db, "lodash", "PAY"));
    expect(h.service).toBe("pay");
    expect(h.repos.map((r) => r.repoUrn)).toEqual(["github:acme/pay"]);
    expect(ok(run(db)).repos.map((r) => r.repoUrn ?? r.root)).toEqual([
      "github:acme/pay",
      "github:acme/shop",
      "/work/scratch",
    ]);
  });

  test("an unknown service is refused with the hardened message", () => {
    const r = run(freshDb(), "lodash", "nope");
    expect(r).toEqual({ ok: false, message: "unknown service 'nope'" });
  });
});
