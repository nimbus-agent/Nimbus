import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createSentrySyncable } from "../../../src/connectors/sentry-sync.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";
import {
  CURSOR_V2_PREFIX,
  ENSURE_MCP,
  encodeCursor,
  ISSUES_PAGE1_RE,
  ISSUES_PAGE2_RE,
  ISSUES_RE,
  PROJECTS_DEFAULT_RE,
  sentryIssue,
  withIsolatedFixture,
} from "./sentry-sync.test-helpers.ts";

const ISSUES_PAGE3_RE = /\/organizations\/test-org\/issues\/\?.*cursor=C3/;

function decodeV2Cursor(cursor: string): {
  lastSeenMs: number;
  resume?: string;
  pendingMax?: number;
} {
  return JSON.parse(
    Buffer.from(cursor.slice(CURSOR_V2_PREFIX.length), "base64url").toString("utf8"),
  ) as { lastSeenMs: number; resume?: string; pendingMax?: number };
}

describe("sentry-sync — issue pass", () => {
  let fixture: ConnectorSyncFixture;

  beforeEach(async () => {
    fixture = createConnectorSyncFixture();
    fixture.fetchMock.install();
    await fixture.vault.set("sentry.auth_token", "sentry-stub-token");
    await fixture.vault.set("sentry.org_slug", "test-org");
    fixture.fetchMock.respond("GET", PROJECTS_DEFAULT_RE, []);
  });

  afterEach(() => {
    fixture.cleanup();
  });

  // ===========================================================================
  // CRITICAL FIX: a truncated descending walk must not strand rows forever.
  // ===========================================================================

  // Reproduces the review's scenario (a): maxPagesPerSync=2 over 3 pages of
  // issues 3@2026-08-03, 2@2026-08-02, 1@2026-08-01. Run 1 must save a resume
  // cursor (not publish issue 3's watermark), and run 2 — continuing from
  // that exact resume URL — must still reach issue 1.
  test("a budget-truncated walk saves a resume cursor, and the next run continues from it and reaches the oldest issue", async () => {
    fixture.fetchMock.respond(
      "GET",
      ISSUES_PAGE1_RE,
      [sentryIssue("3", "2026-08-03T00:00:00.000Z")],
      {
        headers: {
          "content-type": "application/json",
          Link: '<https://sentry.io/api/0/organizations/test-org/issues/?cursor=C2>; rel="next"; results="true"',
        },
      },
    );
    fixture.fetchMock.respond(
      "GET",
      ISSUES_PAGE2_RE,
      [sentryIssue("2", "2026-08-02T00:00:00.000Z")],
      {
        headers: {
          "content-type": "application/json",
          Link: '<https://sentry.io/api/0/organizations/test-org/issues/?cursor=C3>; rel="next"; results="true"',
        },
      },
    );
    fixture.fetchMock.respond(
      "GET",
      ISSUES_PAGE3_RE,
      [sentryIssue("1", "2026-08-01T00:00:00.000Z")],
      { headers: { "content-type": "application/json" } }, // no Link header: this page is terminal
    );

    const syncable = createSentrySyncable({ ...ENSURE_MCP, maxPagesPerSync: 2 });

    const res1 = await syncable.sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      null,
    );
    expect(res1.hasMore).toBe(true);
    if (res1.cursor === null) throw new Error("unexpected null cursor after run 1");
    const decoded1 = decodeV2Cursor(res1.cursor);
    expect(decoded1.resume).toBeDefined();
    expect(decoded1.lastSeenMs).toBe(0); // unchanged: nothing is "caught up" yet

    const idsAfterRun1 = fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE type = 'error_issue'")
      .all()
      .map((r) => r.external_id)
      .sort();
    expect(idsAfterRun1).toEqual(["2", "3"]);

    const callsBeforeRun2 = fixture.fetchMock.calls.length;
    const res2 = await syncable.sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      res1.cursor,
    );
    expect(res2.hasMore).toBe(false);

    // The resume URL — not a freshly built first page — is what run 2 fetched.
    const issueCallsRun2 = fixture.fetchMock.calls
      .slice(callsBeforeRun2)
      .filter((c) => c.url.includes("/issues/"));
    expect(issueCallsRun2[0]?.url).toBe(decoded1.resume);

    const idsAfterRun2 = fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE type = 'error_issue'")
      .all()
      .map((r) => r.external_id)
      .sort();
    expect(idsAfterRun2).toEqual(["1", "2", "3"]); // the previously-unreachable tail is now indexed

    if (res2.cursor === null) throw new Error("unexpected null cursor after run 2");
    const decoded2 = decodeV2Cursor(res2.cursor);
    expect(decoded2.resume).toBeUndefined();
    expect(decoded2.pendingMax).toBeUndefined();
    expect(decoded2.lastSeenMs).toBe(Date.parse("2026-08-03T00:00:00.000Z"));
  });

  // Reproduces the review's scenario (b): a page containing an out-of-order
  // below-cursor row must not stop the walk — the newer row after it must
  // still be indexed.
  test("a page containing an out-of-order below-cursor row still indexes the newer rows after it", async () => {
    const cursor = encodeCursor({ lastSeenMs: Date.parse("2026-07-15T00:00:00.000Z") });
    fixture.fetchMock.respond(
      "GET",
      ISSUES_RE,
      [
        sentryIssue("A", "2026-08-03T00:00:00.000Z"), // above cursor
        sentryIssue("B", "2026-06-01T00:00:00.000Z"), // BELOW cursor, out of order
        sentryIssue("C", "2026-08-02T00:00:00.000Z"), // above cursor, comes AFTER B
      ],
      { headers: { "content-type": "application/json" } }, // no Link header: single page, walk completes
    );
    await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      cursor,
    );
    const ids = fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE type = 'error_issue'")
      .all()
      .map((r) => r.external_id)
      .sort();
    expect(ids).toEqual(["A", "C"]);
  });

  // Starts from an ALREADY-truncated state (a resume + pendingMax on the
  // incoming cursor) so this genuinely exercises "clear on completion" rather
  // than a cold start that never had those fields to begin with — a cold
  // start's output cursor has no resume/pendingMax either way, resumed or
  // not, so it can't tell the fix apart from its absence.
  test("a complete walk resumed from a truncated state clears resume/pendingMax and advances lastSeenMs to the max seen", async () => {
    const resumeUrl = "https://sentry.io/api/0/organizations/test-org/issues/?cursor=RESUME1";
    const cursor = encodeCursor({
      lastSeenMs: Date.parse("2026-07-01T00:00:00.000Z"),
      resume: resumeUrl,
      pendingMax: Date.parse("2026-08-04T00:00:00.000Z"), // higher than this walk's own row
    });
    fixture.fetchMock.respond(
      "GET",
      /cursor=RESUME1/,
      [sentryIssue("1", "2026-08-02T00:00:00.000Z")], // lower than pendingMax
      { headers: { "content-type": "application/json" } }, // no Link header: completes in this run
    );
    const res = await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      cursor,
    );
    if (res.cursor === null) throw new Error("unexpected null cursor");
    const decoded = decodeV2Cursor(res.cursor);
    expect(decoded.resume).toBeUndefined();
    expect(decoded.pendingMax).toBeUndefined();
    // The carried-over pendingMax (2026-08-04) is HIGHER than this walk's own
    // row (2026-08-02) — the final mark must not regress below it.
    expect(decoded.lastSeenMs).toBe(Date.parse("2026-08-04T00:00:00.000Z"));
  });

  // A resume URL Sentry no longer accepts (expired/invalidated cursor) must
  // fall back to a fresh first-page walk in the SAME run, never error out and
  // never leave the connector wedged on a dead cursor.
  test("a rejected resume URL falls back to a fresh walk in the same run and still indexes", async () => {
    const deadResumeUrl =
      "https://sentry.io/api/0/organizations/test-org/issues/?cursor=DEAD&query=lastSeen%3A-30d";
    const cursor = encodeCursor({
      lastSeenMs: Date.parse("2026-07-01T00:00:00.000Z"),
      resume: deadResumeUrl,
      pendingMax: Date.parse("2026-07-10T00:00:00.000Z"),
    });
    fixture.fetchMock.respond("GET", /cursor=DEAD/, { detail: "gone" }, { status: 410 });
    fixture.fetchMock.respond(
      "GET",
      ISSUES_PAGE1_RE,
      [sentryIssue("fresh", "2026-08-05T00:00:00.000Z")],
      { headers: { "content-type": "application/json" } },
    );
    const res = await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      cursor,
    );
    const ids = fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE type = 'error_issue'")
      .all()
      .map((r) => r.external_id);
    expect(ids).toEqual(["fresh"]);
    if (res.cursor === null) throw new Error("unexpected null cursor");
    const decoded = decodeV2Cursor(res.cursor);
    expect(decoded.lastSeenMs).toBe(Date.parse("2026-08-05T00:00:00.000Z"));
    expect(decoded.resume).toBeUndefined();
  });

  // ===========================================================================
  // IMPORTANT B: a failed cold start must not forfeit historyFloorMs forever.
  // ===========================================================================
  test("a failed cold start leaves the cursor null, so a later cold-start-with-floor run still honours historyFloorMs", async () => {
    const floor = Date.now() - 180 * 86_400_000;
    fixture.fetchMock.respond("GET", ISSUES_RE, { detail: "forbidden" }, { status: 403 });
    const res1 = await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full", historyFloorMs: floor },
      null,
    );
    expect(res1.cursor).toBeNull();

    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("sentry.auth_token", "sentry-stub-token");
      await iso.vault.set("sentry.org_slug", "test-org");
      iso.fetchMock.respond("GET", PROJECTS_DEFAULT_RE, []);
      iso.fetchMock.respond("GET", ISSUES_RE, [], {
        headers: { "content-type": "application/json" },
      });
      await createSentrySyncable(ENSURE_MCP).sync(
        { ...iso.createSyncContext("sentry"), depth: "full", historyFloorMs: floor },
        res1.cursor,
      );
      const call = iso.fetchMock.calls.find((c) => c.url.includes("/issues/"));
      const q = new URL(call?.url ?? "https://x/").searchParams.get("query") ?? "";
      expect(q).toMatch(/^lastSeen:-1[789]\dd$/);
    });
  });

  // ===========================================================================
  // ALSO FIX: the next-page Link href must be resolved (relative hrefs) and
  // host-validated (never followed to a foreign host with the bearer token).
  // ===========================================================================
  test("a relative next href is resolved against the request URL, not followed as-is", async () => {
    fixture.fetchMock.respond(
      "GET",
      ISSUES_PAGE1_RE,
      [sentryIssue("1", "2026-08-02T00:00:00.000Z")],
      {
        headers: {
          "content-type": "application/json",
          // Relative — RFC 8288 permits this; an unresolved relative URL
          // makes fetch() throw.
          Link: '</api/0/organizations/test-org/issues/?cursor=C2>; rel="next"; results="true"',
        },
      },
    );
    fixture.fetchMock.respond(
      "GET",
      ISSUES_PAGE2_RE,
      [sentryIssue("2", "2026-08-01T00:00:00.000Z")],
      {
        headers: {
          "content-type": "application/json",
          Link: '<https://sentry.io/api/0/organizations/test-org/issues/?cursor=C3>; rel="next"; results="false"',
        },
      },
    );
    await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      null,
    );
    const issueCalls = fixture.fetchMock.calls.filter((c) => c.url.includes("/issues/"));
    expect(issueCalls).toHaveLength(2);
    expect(issueCalls[1]?.url).toBe(
      "https://sentry.io/api/0/organizations/test-org/issues/?cursor=C2",
    );
    const ids = fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE type = 'error_issue'")
      .all()
      .map((r) => r.external_id)
      .sort();
    expect(ids).toEqual(["1", "2"]);
  });

  test("a foreign-host next href is rejected — the walk ends instead of following it", async () => {
    fixture.fetchMock.respond(
      "GET",
      ISSUES_PAGE1_RE,
      [sentryIssue("1", "2026-08-02T00:00:00.000Z")],
      {
        headers: {
          "content-type": "application/json",
          Link: '<https://evil.example.com/api/0/organizations/test-org/issues/?cursor=C2>; rel="next"; results="true"',
        },
      },
    );
    const res = await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      null,
    );
    const issueCalls = fixture.fetchMock.calls.filter((c) => c.url.includes("/issues/"));
    expect(issueCalls).toHaveLength(1); // never followed to evil.example.com
    expect(res.hasMore).toBe(false); // treated as a complete walk, not a truncated one
    const ids = fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE type = 'error_issue'")
      .all()
      .map((r) => r.external_id);
    expect(ids).toEqual(["1"]); // page 1's own row is still indexed
  });

  // ROUND 2, MINOR: the host check alone would let a same-host http://
  // downgrade through — the bearer token would then go out over cleartext.
  test("an http-downgrade next href is rejected — the walk ends instead of following it", async () => {
    fixture.fetchMock.respond(
      "GET",
      ISSUES_PAGE1_RE,
      [sentryIssue("1", "2026-08-02T00:00:00.000Z")],
      {
        headers: {
          "content-type": "application/json",
          Link: '<http://sentry.io/api/0/organizations/test-org/issues/?cursor=C2>; rel="next"; results="true"',
        },
      },
    );
    const res = await createSentrySyncable(ENSURE_MCP).sync(
      { ...fixture.createSyncContext("sentry"), depth: "full" },
      null,
    );
    const issueCalls = fixture.fetchMock.calls.filter((c) => c.url.includes("/issues/"));
    expect(issueCalls).toHaveLength(1); // never followed over http://
    expect(res.hasMore).toBe(false); // treated as a complete walk, not a truncated one
    const ids = fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE type = 'error_issue'")
      .all()
      .map((r) => r.external_id);
    expect(ids).toEqual(["1"]); // page 1's own row is still indexed
  });
});
