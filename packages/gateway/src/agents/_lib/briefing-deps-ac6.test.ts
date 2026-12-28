// Acceptance AC6, the briefing half (Phase 12 slice 8): the risky bump the deps-watch pass alerted on appears in the
// morning briefing labelled with the team that owns its repository. The pass half is `deps-watch-ac6.test.ts`.
import { expect, test } from "bun:test";

import { upsertIndexedItem } from "../../index/item-store.ts";
import { markSynced } from "../../testing/briefing-fixtures.ts";
import { bump, DAY, freshDb, incident, NOW, pr, service } from "./__fixtures__/deps-seed.ts";
import { buildMorningBriefing } from "./briefing-build.ts";
import { renderBriefing } from "./briefing-render.ts";
import { runDepsWatchPass } from "./deps-watch.ts";

test("AC6: the alerted bump is in the briefing, labelled with its owning team", async () => {
  const db = freshDb();
  markSynced(db, "github", NOW - 1000);
  service(db, "pay", ["github:acme/pay"]);
  upsertIndexedItem(db, {
    service: "backstage",
    type: "catalog_entity",
    externalId: "component:default/pay",
    title: "pay",
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata: {
      kind: "Component",
      name: "pay",
      namespace: "default",
      owner: "payments-team",
      repos: ["github:acme/pay"],
    },
  });
  pr(db, {
    id: "past",
    number: 7,
    state: "merged",
    mergedAt: NOW - 30 * DAY,
    title: "Bump lodash from 4.17.19 to 4.17.20",
    bumps: [bump({ from: "4.17.19", to: "4.17.20" })],
  });
  incident(db, "pay", NOW - 29 * DAY);
  pr(db, {
    id: "open",
    number: 42,
    title: "Bump lodash from 4.17.21 to 5.0.0",
    bumps: [bump({ from: "4.17.21", to: "5.0.0" })],
  });
  await runDepsWatchPass(db, { threshold: 0.6, projectRepos: {}, nowMs: NOW });

  const brief = buildMorningBriefing({
    db,
    nowMs: NOW,
    tz: "UTC",
    gatewayZone: "UTC",
    sections: ["deps"],
    selfPersonId: null,
    serviceConfigs: [],
    staleAfterDays: 90,
  });
  expect(brief.counts.riskyDepPrs).toBe(1);
  const md = renderBriefing(brief);
  expect(md).toContain("Bump lodash from 4.17.21 to 5.0.0");
  expect(md).toContain("group:default/payments-team");
  expect(md).toContain("nimbus deps update lodash");
  db.close();
});
