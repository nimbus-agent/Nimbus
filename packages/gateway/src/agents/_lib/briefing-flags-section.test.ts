import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { upsertIndexedItem } from "../../index/item-store.ts";
import { markSynced } from "../../testing/briefing-fixtures.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { buildMorningBriefing } from "./briefing-build.ts";
import type { BriefingBuildInput } from "./briefing-types.ts";

const NOW = Date.UTC(2026, 10, 30, 8, 0, 0);
const DAY = 86_400_000;

let db: Database;
beforeEach(() => {
  db = openMemoryIndexDatabase();
});
afterEach(() => {
  db.close();
});

function input(over: Partial<BriefingBuildInput> = {}): BriefingBuildInput {
  return {
    db,
    nowMs: NOW,
    tz: "UTC",
    gatewayZone: "UTC",
    sections: ["flags"],
    selfPersonId: null,
    serviceConfigs: [],
    staleAfterDays: 90,
    ...over,
  };
}

function flag(service: string, key: string, metadata: Record<string, unknown>): void {
  upsertIndexedItem(db, {
    service,
    type: "feature_flag",
    externalId: key,
    title: key,
    url: `https://flags.example/${key}`,
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata,
  });
}

function section(b: ReturnType<typeof buildMorningBriefing>) {
  const s = b.sections.find((x) => x.section === "flags");
  if (s === undefined) throw new Error("no flags section");
  return s;
}

describe("briefing flags section", () => {
  test("with no flag connector the section is omitted: no block, no gap", () => {
    const b = buildMorningBriefing(input());
    expect(b.sections.some((x) => x.section === "flags")).toBe(false);
    expect(JSON.stringify(b.gaps)).not.toContain("flags");
    expect(b.counts.staleFlags).toBe(0);
  });

  test("a stale LaunchDarkly flag is one row naming its rule", () => {
    markSynced(db, "launchdarkly", NOW - 60_000);
    flag("launchdarkly", "proj:old", { env_states: { prod: true }, updated_at: NOW - 200 * DAY });
    flag("launchdarkly", "proj:new", { env_states: { prod: true }, updated_at: NOW - DAY });
    const b = buildMorningBriefing(input());
    const s = section(b);
    expect(s.title).toBe("Stale flags");
    expect(s.rows).toHaveLength(1);
    expect(JSON.stringify(s.rows[0])).toContain("proj:old");
    expect(JSON.stringify(s.rows[0])).toContain("on-everywhere-unchanged");
    expect(b.counts.staleFlags).toBe(1);
  });

  test("only Split flags: no rows, a note says they could not be judged", () => {
    markSynced(db, "split", NOW - 60_000);
    flag("split", "ws:a", { updated_at: NOW - 400 * DAY });
    flag("split", "ws:b", {});
    const s = section(buildMorningBriefing(input()));
    expect(s.rows).toEqual([]);
    expect(s.emptyText).toBeNull();
    expect(s.notes.join(" ")).toContain("2 Flagsmith/Split flag(s) could not be judged");
  });

  test("nothing stale and nothing un-judgeable reads 'No stale flags.'", () => {
    markSynced(db, "launchdarkly", NOW - 60_000);
    flag("launchdarkly", "proj:new", { env_states: { prod: true }, updated_at: NOW - DAY });
    expect(section(buildMorningBriefing(input())).emptyText).toBe("No stale flags.");
  });

  test("an unverifiable flag is noted", () => {
    markSynced(db, "launchdarkly", NOW - 60_000);
    flag("launchdarkly", "proj:x", { env_states: { prod: true } });
    const s = section(buildMorningBriefing(input()));
    expect(s.notes.join(" ")).toContain("1 flag(s) have no change time and were not judged.");
  });

  test("caps at 10 with a more-note", () => {
    markSynced(db, "unleash", NOW - 60_000);
    for (let i = 0; i < 12; i++)
      flag("unleash", `p:f${String(i).padStart(2, "0")}`, { stale: true });
    const s = section(buildMorningBriefing(input()));
    expect(s.rows).toHaveLength(10);
    expect(s.notes).toContain("and 2 more");
  });

  test("not built when not selected", () => {
    const b = buildMorningBriefing(input({ sections: ["mail"] }));
    expect(b.sections.some((x) => x.section === "flags")).toBe(false);
  });
});
