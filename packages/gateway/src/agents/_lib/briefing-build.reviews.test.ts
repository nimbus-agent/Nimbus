import { expect, test } from "bun:test";

import { markSynced, seedItem, setSnapshot } from "../../testing/briefing-fixtures.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { buildMorningBriefing, CAPS } from "./briefing-build.ts";

const NOW = Date.UTC(2026, 10, 12, 8, 30);

test("review lists longer than the briefing shows say how many were left out", () => {
  const db = openMemoryIndexDatabase();
  markSynced(db, "github", NOW);
  const seed = (from: number, count: number): string[] =>
    Array.from({ length: count }, (_, i) => {
      const n = from + i;
      seedItem(db, {
        service: "github",
        type: "pr",
        externalId: `o/r#${String(n)}`,
        title: `PR ${String(n)}`,
        modifiedAt: NOW - n,
        metadata: { repo: "o/r", number: n, state: "open", branch: `b${String(n)}` },
      });
      return `o/r#${String(n)}`;
    });
  setSnapshot(db, "github", "review_requested", seed(100, CAPS.requested + 2), NOW);
  setSnapshot(db, "github", "authored_open", seed(200, CAPS.authored + 3), NOW);

  const [reviews] = buildMorningBriefing({
    db,
    nowMs: NOW,
    tz: "UTC",
    gatewayZone: "UTC",
    sections: ["reviews"],
    selfPersonId: null,
    serviceConfigs: [],
    staleAfterDays: 90,
  }).sections;

  expect(reviews?.rows).toHaveLength(CAPS.requested + CAPS.authored);
  expect(reviews?.notes).toContain("and 2 more review requests");
  expect(reviews?.notes).toContain("and 3 more of your pull requests");
  db.close();
});
