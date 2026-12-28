import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createJenkinsSyncable } from "../../../src/connectors/jenkins-sync.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";
import {
  BASE_URL,
  BUILDS_LIST_RE_BUILD_A,
  BUILDS_LIST_RE_BUILD_B,
  decodeCursorJson,
  ENSURE_MCP,
  encodeCursor,
  JOBS_LIST_RE,
} from "./jenkins-sync.test-helpers.ts";

describe("jenkins-sync — with shared fixture", () => {
  let fixture: ConnectorSyncFixture;

  beforeEach(async () => {
    fixture = createConnectorSyncFixture();
    fixture.fetchMock.install();
    await fixture.vault.set("jenkins.base_url", BASE_URL);
    await fixture.vault.set("jenkins.username", "jenkins-stub-user");
    await fixture.vault.set("jenkins.api_token", "jenkins-stub-token");
  });

  afterEach(() => {
    fixture.cleanup();
  });

  describe("build upsert filters", () => {
    test("build with number <= lastSeen → skipped", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, {
        jobs: [{ name: "build-a", fullName: "team/build-a" }],
      });
      const recentTs = Date.now() - 60_000;
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_A, {
        builds: [
          { number: 3, timestamp: recentTs, result: "SUCCESS" },
          { number: 4, timestamp: recentTs, result: "SUCCESS" },
        ],
      });
      const res = await createJenkinsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("jenkins"),
        encodeCursor({ jobs: { "team/build-a": 4 } }),
      );
      expect(res.itemsUpserted).toBe(0);
    });

    test("build with timestamp < floorMs → skipped", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, {
        jobs: [{ name: "build-a", fullName: "team/build-a" }],
      });
      const wayOldTs = Date.now() - 30 * 86_400_000;
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_A, {
        builds: [{ number: 1, timestamp: wayOldTs, result: "SUCCESS" }],
      });
      const res = await createJenkinsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("jenkins"),
        null,
      );
      expect(res.itemsUpserted).toBe(0);
    });

    test("building:true + no result → title includes ' (running)' suffix", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, {
        jobs: [{ name: "build-a", fullName: "team/build-a" }],
      });
      const recentTs = Date.now() - 60_000;
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_A, {
        builds: [{ number: 7, timestamp: recentTs, building: true }],
      });
      const res = await createJenkinsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("jenkins"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
      const row = fixture.db
        .query<{ title: string }, []>("SELECT title FROM item WHERE service = 'jenkins'")
        .get();
      expect(row?.title).toBe("team/build-a #7 (running)");
    });

    test("result non-empty → title appends ' — <result>'", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, {
        jobs: [{ name: "build-a", fullName: "team/build-a" }],
      });
      const recentTs = Date.now() - 60_000;
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_A, {
        builds: [{ number: 9, timestamp: recentTs, result: "FAILURE" }],
      });
      const res = await createJenkinsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("jenkins"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
      const row = fixture.db
        .query<{ title: string }, []>("SELECT title FROM item WHERE service = 'jenkins'")
        .get();
      expect(row?.title).toBe("team/build-a #9 — FAILURE");
    });

    test("neither result nor building → bare title (no suffix)", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, {
        jobs: [{ name: "build-a", fullName: "team/build-a" }],
      });
      const recentTs = Date.now() - 60_000;
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_A, {
        builds: [{ number: 11, timestamp: recentTs }],
      });
      const res = await createJenkinsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("jenkins"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
      const row = fixture.db
        .query<{ title: string }, []>("SELECT title FROM item WHERE service = 'jenkins'")
        .get();
      expect(row?.title).toBe("team/build-a #11");
    });

    test("builds-list missing 'builds' array → 0 upserts", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, {
        jobs: [{ name: "build-a", fullName: "team/build-a" }],
      });
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_A, { somethingElse: true });
      const res = await createJenkinsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("jenkins"),
        null,
      );
      expect(res.itemsUpserted).toBe(0);
    });

    test("non-record build entry → skipped", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, {
        jobs: [{ name: "build-a", fullName: "team/build-a" }],
      });
      const recentTs = Date.now() - 60_000;
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_A, {
        builds: [42, "string", null, { number: 5, timestamp: recentTs, result: "SUCCESS" }],
      });
      const res = await createJenkinsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("jenkins"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
    });

    test("build without `number` field → skipped", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, {
        jobs: [{ name: "build-a", fullName: "team/build-a" }],
      });
      const recentTs = Date.now() - 60_000;
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_A, {
        builds: [
          { timestamp: recentTs, result: "SUCCESS" },
          { number: 8, timestamp: recentTs, result: "SUCCESS" },
        ],
      });
      const res = await createJenkinsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("jenkins"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
    });
  });

  describe("multi-job cursor", () => {
    test("two jobs, one build each → cursor.jobs has both entries with their numbers", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, {
        jobs: [
          { name: "build-a", fullName: "team/build-a" },
          { name: "build-b", fullName: "team/build-b" },
        ],
      });
      const recentTs = Date.now() - 60_000;
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_A, {
        builds: [{ number: 11, timestamp: recentTs, result: "SUCCESS" }],
      });
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_B, {
        builds: [{ number: 22, timestamp: recentTs, result: "SUCCESS" }],
      });
      const res = await createJenkinsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("jenkins"),
        null,
      );
      expect(res.itemsUpserted).toBe(2);
      const decoded = decodeCursorJson(res.cursor!) as { jobs: Record<string, number> };
      expect(decoded.jobs).toEqual({ "team/build-a": 11, "team/build-b": 22 });
    });

    test("second sync with cursor → uses recorded lastSeen as floor; older builds skipped", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, {
        jobs: [{ name: "build-a", fullName: "team/build-a" }],
      });
      const recentTs = Date.now() - 60_000;
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_A, {
        builds: [
          { number: 5, timestamp: recentTs, result: "SUCCESS" },
          { number: 6, timestamp: recentTs, result: "SUCCESS" },
          { number: 7, timestamp: recentTs, result: "SUCCESS" },
        ],
      });
      const res = await createJenkinsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("jenkins"),
        encodeCursor({ jobs: { "team/build-a": 6 } }),
      );
      expect(res.itemsUpserted).toBe(1);
      const row = fixture.db
        .query<{ external_id: string }, []>(
          "SELECT external_id FROM item WHERE service = 'jenkins'",
        )
        .get();
      expect(row?.external_id).toBe("team/build-a#7");
      const decoded = decodeCursorJson(res.cursor!) as { jobs: Record<string, number> };
      expect(decoded.jobs["team/build-a"]).toBe(7);
    });

    test("builds with duration + url populate metadata correctly", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, {
        jobs: [
          {
            name: "build-a",
            fullName: "team/build-a",
            url: "https://jenkins.example.com/job/team/job/build-a/",
          },
        ],
      });
      const recentTs = Date.now() - 60_000;
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_A, {
        builds: [
          {
            number: 42,
            timestamp: recentTs,
            result: "SUCCESS",
            duration: 12_345,
            url: "https://jenkins.example.com/job/team/job/build-a/42/",
          },
        ],
      });
      const res = await createJenkinsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("jenkins"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
      const row = fixture.db
        .query<{ metadata: string; url: string | null }, []>(
          "SELECT metadata, url FROM item WHERE service = 'jenkins'",
        )
        .get();
      expect(row?.url).toBe("https://jenkins.example.com/job/team/job/build-a/42/");
      const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
      expect(meta.jobName).toBe("team/build-a");
      expect(meta.buildNumber).toBe(42);
      expect(meta.result).toBe("SUCCESS");
      expect(meta.building).toBe(false);
      expect(meta.duration_ms).toBe(12_345);
    });
  });

  describe("full-cycle", () => {
    test("2 jobs × 2 builds each → 4 upserts in ascending external_id order", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, {
        jobs: [
          { name: "build-a", fullName: "team/build-a" },
          { name: "build-b", fullName: "team/build-b" },
        ],
      });
      const recentTs = Date.now() - 60_000;
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_A, {
        builds: [
          { number: 1, timestamp: recentTs, result: "SUCCESS" },
          { number: 2, timestamp: recentTs, result: "FAILURE" },
        ],
      });
      fixture.fetchMock.respond("GET", BUILDS_LIST_RE_BUILD_B, {
        builds: [
          { number: 1, timestamp: recentTs, result: "SUCCESS" },
          { number: 2, timestamp: recentTs, result: "ABORTED" },
        ],
      });
      const res = await createJenkinsSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("jenkins"),
        null,
      );
      expect(res.itemsUpserted).toBe(4);
      const rows = fixture.db
        .query<{ external_id: string }, []>(
          "SELECT external_id FROM item WHERE service = 'jenkins' ORDER BY external_id",
        )
        .all();
      expect(rows.map((r: { external_id: string }) => r.external_id)).toEqual([
        "team/build-a#1",
        "team/build-a#2",
        "team/build-b#1",
        "team/build-b#2",
      ]);
    });

    test("emits no notifications", async () => {
      fixture.fetchMock.respond("GET", JOBS_LIST_RE, { jobs: [] });
      await createJenkinsSyncable(ENSURE_MCP).sync(fixture.createSyncContext("jenkins"), null);
      expect(fixture.notifications.emitted).toHaveLength(0);
    });
  });
});
