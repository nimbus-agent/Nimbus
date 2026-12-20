import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { dayRange } from "../../briefing/briefing-day.ts";
import { createBriefingStore } from "../../briefing/briefing-store.ts";
import { dbRun } from "../../db/write.ts";
import { itemPrimaryKey, upsertIndexedItem } from "../../index/item-store.ts";
import { markSynced } from "../../testing/briefing-fixtures.ts";
import { bump, freshDb, NOW, pr } from "./__fixtures__/deps-seed.ts";
import { buildMorningBriefing } from "./briefing-build.ts";
import { depsSection, lastOkBriefingFiredAt } from "./briefing-deps-section.ts";
import { renderBriefing } from "./briefing-render.ts";
import type { Ctx } from "./briefing-section-kit.ts";
import type { BriefingBrief, BriefingBuildInput, RowPart } from "./briefing-types.ts";
import { upsertDepsWatchMarker } from "./deps-watch-store.ts";

let db: Database;
beforeEach(() => {
  db = freshDb();
  markSynced(db, "github", NOW - 1000);
});
afterEach(() => {
  db.close();
});

function input(): BriefingBuildInput {
  return {
    db,
    nowMs: NOW,
    tz: "UTC",
    gatewayZone: "UTC",
    sections: ["deps"],
    selfPersonId: null,
    serviceConfigs: [],
    staleAfterDays: 90,
  };
}

/** A Backstage Component owned by `owner`, binding `repo` (`owner/name`). */
function team(name: string, owner: string, repos: string[]): void {
  upsertIndexedItem(db, {
    service: "backstage",
    type: "catalog_entity",
    externalId: `component:default/${name}`,
    title: name,
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata: {
      kind: "Component",
      name,
      namespace: "default",
      owner,
      repos: repos.map((r) => `github:${r}`),
    },
  });
}

type Alert = {
  id: string;
  repo: string;
  number: number;
  score: number;
  title?: string;
  pkg?: string;
  evaluatedAtMs?: number;
  state?: "open" | "merged" | "closed";
};

function alert(a: Alert): void {
  pr(db, {
    id: a.id,
    repo: a.repo,
    number: a.number,
    state: a.state ?? "open",
    title: a.title ?? `Bump ${a.pkg ?? "lodash"} from 1.0.0 to 2.0.0`,
    bumps: [bump({ package: a.pkg ?? "lodash" })],
  });
  upsertDepsWatchMarker(db, {
    itemId: itemPrimaryKey("github", a.id),
    toKey: "k",
    evaluatedAtMs: a.evaluatedAtMs ?? NOW - 3600_000,
    score: a.score,
    alerted: true,
    firstRun: false,
    summary: {
      packages: [a.pkg ?? "lodash"],
      factors: [{ id: "jump", value: 1, evidence: "a major version jump" }],
    },
  });
}

const section = (b: BriefingBrief) => {
  const s = b.sections.find((x) => x.section === "deps");
  if (s === undefined) throw new Error("no deps section");
  return s;
};
const rowText = (row: readonly RowPart[]): string =>
  row.map((p) => (p.t === "link" ? p.title : p.text)).join("");

describe("the deps section", () => {
  test("one row per PR, grouped by first owning team, teamless last; counted once", () => {
    team("pay", "group:default/zebra", ["acme/pay"]);
    team("pay2", "alpha", ["acme/pay"]);
    team("web", "beta", ["acme/web"]);
    alert({ id: "a", repo: "acme/pay", number: 1, score: 0.9 });
    alert({ id: "b", repo: "acme/web", number: 2, score: 0.8 });
    alert({ id: "c", repo: "acme/none", number: 3, score: 0.95 });
    const b = buildMorningBriefing(input());
    const rows = section(b).rows.map(rowText);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("group:default/alpha, group:default/zebra");
    expect(rows[1]).toContain("group:default/beta");
    expect(rows[2]).toContain("no owning team");
    expect(rows[0]).toContain("score 0.90");
    expect(rows[0]).toContain("a major version jump");
    expect(rows[0]).toContain("nimbus deps update lodash");
    expect(b.counts.riskyDepPrs).toBe(3);
  });

  test("the top 10 are chosen by score before the team sort", () => {
    team("z", "zebra", ["acme/z"]);
    team("a", "alpha", ["acme/a"]);
    alert({ id: "hot", repo: "acme/z", number: 1, score: 1 });
    for (let i = 0; i < 10; i++) {
      alert({ id: `p${String(i)}`, repo: "acme/a", number: 10 + i, score: 0.61 + i / 100 });
    }
    const b = buildMorningBriefing(input());
    const s = section(b);
    expect(s.rows).toHaveLength(10);
    expect(rowText(s.rows[0] ?? [])).toContain("group:default/alpha");
    expect(rowText(s.rows[9] ?? [])).toContain("group:default/zebra");
    expect(s.rows.some((r) => rowText(r).includes("group:default/zebra"))).toBe(true);
    expect(s.rows.some((r) => rowText(r).includes("score 0.61"))).toBe(false);
    expect(s.notes).toEqual(["1 more open bump PRs scored above the threshold"]);
    expect(b.counts.riskyDepPrs).toBe(11);
  });

  test("a closed PR is dropped", () => {
    alert({ id: "x", repo: "acme/pay", number: 1, score: 0.9, state: "closed" });
    const b = buildMorningBriefing(input());
    expect(section(b).rows).toHaveLength(0);
    expect(section(b).emptyText).toBe("No new risky dependency PRs.");
    expect(b.counts.riskyDepPrs).toBe(0);
  });

  test("the cutoff is the newest ok run before now; a failed run does not move it", () => {
    alert({ id: "old", repo: "acme/pay", number: 1, score: 0.9, evaluatedAtMs: NOW - 5000 });
    alert({ id: "new", repo: "acme/pay", number: 2, score: 0.9, evaluatedAtMs: NOW - 1000 });
    const store = createBriefingStore(db);
    store.insertRun({ firedAt: NOW - 3000, firedBy: "manual", status: "ok", headline: "h" });
    store.insertRun({ firedAt: NOW - 500, firedBy: "schedule", status: "failed", headline: "h" });
    store.insertRun({ firedAt: NOW - 400, firedBy: "schedule", status: "skipped", headline: "h" });
    expect(section(buildMorningBriefing(input())).rows).toHaveLength(1);
    store.insertRun({ firedAt: NOW - 200, firedBy: "manual", status: "ok", headline: "h" });
    expect(section(buildMorningBriefing(input())).rows).toHaveLength(0);
  });

  test("a run at or after now is not a prior run", () => {
    alert({ id: "a", repo: "acme/pay", number: 1, score: 0.9 });
    createBriefingStore(db).insertRun({
      firedAt: NOW,
      firedBy: "manual",
      status: "ok",
      headline: "h",
    });
    expect(section(buildMorningBriefing(input())).rows).toHaveLength(1);
  });

  test("an automatic section with no connected source is left out of the brief", () => {
    dbRun(db, "DELETE FROM sync_state", []);
    const b = buildMorningBriefing({ ...input(), sections: ["deps"] });
    expect(b.sections.some((s) => s.section === "deps")).toBe(false);
  });

  test("hostile title, package and owner text is rendered inert", () => {
    team("evil", "group:default/[x](http://e.example)\u202E`<b>", ["acme/pay"]);
    alert({
      id: "h",
      repo: "acme/pay",
      number: 1,
      score: 0.9,
      title: "[click](javascript:alert(1)) <img src=x>",
      pkg: "pkg`](http://e.example)",
    });
    const md = renderBriefing(buildMorningBriefing(input()));
    // Every bracket of hostile text is backslash-escaped, so none opens a link; the only live link is
    // the PR's own.
    expect(md).not.toMatch(/(?<!\\)\]\((?!https:\/\/github\.com\/acme\/pay\/pull\/1\))/);
    expect(md).not.toContain("\u202E");
    expect(md).toContain("](https://github.com/acme/pay/pull/1)");
    expect(md).toContain("`nimbus deps update pkg");
    // The hostile owner is shown, with its brackets and backtick neutralised.
    expect(md).toContain("group:default/\\[x\\](http://e.example)");
  });

  test("the builder called directly with no connected source returns the not-connected block", () => {
    dbRun(db, "DELETE FROM sync_state", []);
    const ctx: Ctx = { input: input(), day: dayRange(NOW, "UTC"), gaps: [], freshness: [] };
    const out = depsSection(ctx);
    expect(out.block.emptyText).toContain("No source is connected");
    expect(out.counts).toEqual({});
    expect(ctx.gaps).toHaveLength(1);
  });

  test("a marker with no summary still lists, with no package hint; two teamless PRs keep score order", () => {
    for (const [id, n, score] of [
      ["s1", 1, 0.7],
      ["s2", 2, 0.9],
    ] as const) {
      pr(db, { id, repo: "", number: n, title: `T${id}`, bumps: [bump()] });
      upsertDepsWatchMarker(db, {
        itemId: itemPrimaryKey("github", id),
        toKey: "k",
        evaluatedAtMs: NOW - 1000,
        score,
        alerted: true,
        firstRun: false,
        summary: null,
      });
    }
    const rows = section(buildMorningBriefing(input())).rows.map(rowText);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Ts2");
    expect(rows[1]).toContain("Ts1");
    for (const r of rows) {
      expect(r).toContain("no owning team");
      expect(r).not.toContain("nimbus deps update");
    }
  });

  test("a summary with packages but no factors has no factor text; no packages means no hint", () => {
    pr(db, { id: "e", repo: "acme/pay", number: 5, bumps: [bump()] });
    upsertDepsWatchMarker(db, {
      itemId: itemPrimaryKey("github", "e"),
      toKey: "k",
      evaluatedAtMs: NOW - 1000,
      score: 0.8,
      alerted: true,
      firstRun: false,
      summary: { packages: [], factors: [] },
    });
    const rows = section(buildMorningBriefing(input())).rows.map(rowText);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(/score 0\.80 - no owning team$/);
  });

  test("lastOkBriefingFiredAt is null with no briefing run", () => {
    expect(lastOkBriefingFiredAt(db, NOW)).toBeNull();
  });

  test("a stored counts row without riskyDepPrs reads it as 0", () => {
    const store = createBriefingStore(db);
    const id = store.insertRun({ firedAt: 1, firedBy: "manual", status: "ok", headline: "a" });
    const legacy = JSON.stringify({
      meetings: 1,
      onCallShifts: 0,
      incidents: 2,
      reviews: 0,
      ticketsDue: 0,
      unreadMail: 0,
      unreadChat: 0,
      staleFlags: 3,
    });
    db.run("UPDATE briefing_run SET counts_json = ? WHERE id = ?", [legacy, id]);
    expect(store.get(id)?.counts?.riskyDepPrs).toBe(0);
    expect(store.get(id)?.counts?.staleFlags).toBe(3);
  });
});
