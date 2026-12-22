import { expect, test } from "bun:test";
import { createMemoryIndexDb, describeWithFetchRestore } from "./connector-sync-test-helpers.ts";
import { JSM_MAX_PAGES, JSM_MAX_SCHEDULES, runJsmOncall } from "./jsm-oncall.ts";
import {
  CID,
  CREDS,
  ctxFor,
  happy,
  install,
  NOW,
  OPS,
  type Reply,
  rows,
  SITE,
} from "./testing/jsm-oncall.test-helpers.ts";

describeWithFetchRestore("jsm oncall refresh", () => {
  test("a complete refresh replaces its set and leaves Jira issues alone; an empty list deletes all", async () => {
    const db = createMemoryIndexDb();
    try {
      db.run(
        `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
         VALUES ('jira:K-1', 'jira', 'issue', 'K-1', 't', 1, 1)`,
      );
      install(happy());
      await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW);
      install(
        happy({
          [`${OPS}/schedules/sch1/next-on-calls`]: { body: { nextOnCallParticipants: [] } },
        }),
      );
      const second = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW + 1);
      expect(second.outcome).toEqual({ complete: true, upserted: 1, deleted: 1 });
      install(happy({ [`${OPS}/schedules`]: { body: { values: [] } } }));
      const third = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW + 2);
      expect(third.outcome).toEqual({ complete: true, upserted: 0, deleted: 1 });
      expect(db.query("SELECT COUNT(*) AS n FROM item WHERE type = 'issue'").get()).toEqual({
        n: 1,
      });
    } finally {
      db.close();
    }
  });

  test("an unparseable schedule entry is partial: nothing deleted, valid schedules still upserted", async () => {
    const db = createMemoryIndexDb();
    try {
      install(happy());
      await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW);
      install(
        happy({
          [`${OPS}/schedules`]: {
            body: { values: [{ name: "Primary" }, { id: "sch1", name: "P" }] },
          },
        }),
      );
      const run = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW + 1);
      expect(run.outcome).toEqual({ complete: false, upserted: 2, deleted: 0 });
      install(happy({ [`${OPS}/schedules`]: { body: { values: [{ name: "Primary" }] } } }));
      const only = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW + 2);
      expect(only.outcome).toEqual({ complete: false, upserted: 0, deleted: 0 });
      expect(rows(db)).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test("a non-array participant field is partial and keeps the stored responders", async () => {
    const db = createMemoryIndexDb();
    try {
      install(happy());
      await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW);
      install(
        happy({ [`${OPS}/schedules/sch1/on-calls`]: { body: { onCallParticipants: "invalid" } } }),
      );
      const run = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW + 1);
      expect(run.outcome?.complete).toBe(false);
      expect(run.outcome?.deleted).toBe(0);
      expect(rows(db)).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test("a user entry with no readable id is partial and keeps the stored responder's shift", async () => {
    const db = createMemoryIndexDb();
    try {
      install(happy());
      await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW);
      const before = rows(db).length;
      install(
        happy({
          [`${OPS}/schedules/sch1/on-calls`]: {
            body: { onCallParticipants: [{ type: "user", name: "Alice" }] },
          },
        }),
      );
      const run = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW + 1);
      expect(run.outcome?.complete).toBe(false);
      expect(run.outcome?.deleted).toBe(0);
      expect(rows(db)).toHaveLength(before);
    } finally {
      db.close();
    }
  });

  test("a relative links.next (Atlassian's documented form) is followed and the set is replaced", async () => {
    const db = createMemoryIndexDb();
    try {
      install(
        happy({
          [`${OPS}/schedules`]: {
            body: {
              values: [{ id: "sch1", name: "A" }],
              links: { next: "/v1/schedules?offset=1" },
            },
          },
          [`${OPS}/schedules?offset=1`]: { body: { values: [], links: { next: null } } },
        }),
      );
      const run = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW);
      expect(run.outcome?.complete).toBe(true);
    } finally {
      db.close();
    }
  });

  test("a user nested in an escalation is indexed for both current and next shifts", async () => {
    const db = createMemoryIndexDb();
    try {
      install(
        happy({
          [`${OPS}/schedules/sch1/on-calls`]: {
            body: {
              onCallParticipants: [
                {
                  id: "esc",
                  type: "escalation",
                  onCallParticipants: [{ id: "acc-9", name: "Nina", type: "user" }],
                },
              ],
            },
          },
          [`${OPS}/schedules/sch1/next-on-calls`]: {
            body: {
              nextOnCallParticipants: [
                {
                  id: "esc",
                  type: "escalation",
                  nextOnCallParticipants: [{ id: "acc-8", name: "Omar", type: "user" }],
                },
              ],
            },
          },
        }),
      );
      const run = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW);
      expect(run.outcome).toEqual({ complete: true, upserted: 2, deleted: 0 });
      expect(rows(db).map((r) => r.title)).toEqual([
        "On call: Nina — Primary rotation",
        "Next on call: Omar — Primary rotation",
      ]);
    } finally {
      db.close();
    }
  });

  test("links.next is followed on the pinned host: every page is read before the set is replaced", async () => {
    const db = createMemoryIndexDb();
    try {
      const page2 = `${OPS}/schedules?offset=1`;
      const { calls } = install(
        happy({
          [`${OPS}/schedules`]: {
            body: { values: [{ id: "sch1", name: "A" }], links: { next: page2 } },
          },
          [page2]: { body: { values: [{ id: "sch2", name: "B" }] } },
          [`${OPS}/schedules/sch2/on-calls`]: {
            body: { onCallParticipants: [{ id: "acc-3", name: "Pia", type: "user" }] },
          },
          [`${OPS}/schedules/sch2/next-on-calls`]: { body: { nextOnCallParticipants: [] } },
        }),
      );
      const run = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW);
      expect(run.outcome).toEqual({ complete: true, upserted: 3, deleted: 0 });
      expect(calls.some((c) => c.url === page2)).toBe(true);
      expect(calls.some((c) => c.url.includes("/schedules/sch2/on-calls"))).toBe(true);
    } finally {
      db.close();
    }
  });

  test("a links.next off the pinned host (or another cloud id) is never requested and is partial", async () => {
    const db = createMemoryIndexDb();
    try {
      install(happy());
      await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW);
      for (const next of [
        "https://evil.example/jsm/ops/api/x/v1/schedules",
        "https://api.atlassian.com/jsm/ops/api/ffffffff-0000-4000-8000-000000000000/v1/schedules",
        `http://api.atlassian.com/jsm/ops/api/${CID}/v1/schedules`,
      ]) {
        const { calls } = install(
          happy({
            [`${OPS}/schedules`]: {
              body: { values: [{ id: "sch1", name: "P" }], links: { next } },
            },
          }),
        );
        const run = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW + 1);
        expect(calls.some((c) => c.url === next)).toBe(false);
        expect(run.outcome?.complete).toBe(false);
        expect(run.outcome?.deleted).toBe(0);
      }
      expect(rows(db)).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test("a failing or unparseable second schedules page is partial; page 1 schedules are still read", async () => {
    const db = createMemoryIndexDb();
    try {
      for (const second of [{ status: 500 }, { text: "{nope" }] as Reply[]) {
        const page2 = `${OPS}/schedules?offset=1`;
        install(
          happy({
            [`${OPS}/schedules`]: {
              body: { values: [{ id: "sch1", name: "P" }], links: { next: page2 } },
            },
            [page2]: second,
          }),
        );
        const run = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW);
        expect(run.outcome).toEqual({ complete: false, upserted: 2, deleted: 0 });
      }
    } finally {
      db.close();
    }
  });

  test("the 50-schedule cap across pages, and an endless links.next chain, are partial", async () => {
    const db = createMemoryIndexDb();
    try {
      const mk = (from: number): Array<{ id: string; name: string }> =>
        Array.from({ length: 30 }, (_, i) => ({ id: `s${String(from + i)}`, name: "n" }));
      const p2 = `${OPS}/schedules?offset=30`;
      const { calls } = install((url) => {
        if (url === `${SITE}/rest/api/3/myself`) return { body: { accountId: "x" } };
        if (url === `${OPS}/schedules`) return { body: { values: mk(0), links: { next: p2 } } };
        if (url === p2) {
          return { body: { values: mk(30), links: { next: `${OPS}/schedules?offset=60` } } };
        }
        if (url.endsWith("/on-calls")) return { body: { onCallParticipants: [] } };
        if (url.endsWith("/next-on-calls")) return { body: { nextOnCallParticipants: [] } };
        return undefined;
      });
      const run = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW);
      expect(run.outcome?.complete).toBe(false);
      expect(run.outcome?.deleted).toBe(0);
      expect(calls.filter((c) => c.url.endsWith("/on-calls"))).toHaveLength(JSM_MAX_SCHEDULES);
      expect(calls.some((c) => c.url.endsWith("offset=60"))).toBe(false);

      const loop = install((url) => {
        if (url === `${SITE}/rest/api/3/myself`) return { body: { accountId: "x" } };
        if (new URL(url).pathname === new URL(`${OPS}/schedules`).pathname) {
          return { body: { values: [], links: { next: `${OPS}/schedules?offset=1` } } };
        }
        return undefined;
      });
      const endless = await runJsmOncall(ctxFor(db, { "jira.cloud_id": CID }), CREDS, {}, NOW + 1);
      expect(endless.outcome?.complete).toBe(false);
      expect(loop.calls.filter((c) => c.url.includes("/schedules")).length).toBeLessThanOrEqual(
        JSM_MAX_PAGES,
      );
    } finally {
      db.close();
    }
  });
});
