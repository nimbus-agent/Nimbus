import { describe, expect, test } from "bun:test";

import { createSlackSyncable } from "../../../src/connectors/slack-sync.ts";
import { createConnectorSyncFixture } from "../../helpers/connector-sync-harness.ts";
import {
  CURSOR_PREFIX,
  ENSURE_MCP,
  encodeCursor,
  fixture,
  setupSlackFixture,
} from "./slack-sync.test-helpers.ts";

setupSlackFixture();

describe("slack-sync — credential short-circuits", () => {
  test("returns noop when vault credential is absent", async () => {
    const empty = createConnectorSyncFixture();
    empty.fetchMock.install();
    try {
      const syncable = createSlackSyncable(ENSURE_MCP);
      const res = await syncable.sync(empty.createSyncContext("slack"), null);
      expect(res.hasMore).toBe(false);
      expect(res.itemsUpserted).toBe(0);
      expect(res.itemsDeleted).toBe(0);
      expect(empty.fetchMock.calls).toHaveLength(0);
    } finally {
      empty.cleanup();
    }
  });

  test("returns noop when vault stores empty string", async () => {
    const empty = createConnectorSyncFixture();
    empty.fetchMock.install();
    try {
      await empty.vault.set("slack.oauth", "");
      const syncable = createSlackSyncable(ENSURE_MCP);
      const res = await syncable.sync(empty.createSyncContext("slack"), null);
      expect(res.hasMore).toBe(false);
      expect(empty.fetchMock.calls).toHaveLength(0);
    } finally {
      empty.cleanup();
    }
  });

  test("fails the run when the stored token cannot be read", async () => {
    await fixture.vault.set("slack.oauth", "{not json");
    const syncable = createSlackSyncable(ENSURE_MCP);
    await expect(syncable.sync(fixture.createSyncContext("slack"), null)).rejects.toThrow(
      "slack sign-in: could not sign in",
    );
    expect(fixture.fetchMock.calls).toHaveLength(0);
  });
});

function stageListEmpty(): void {
  fixture.fetchMock.respond("POST", "https://slack.com/api/auth.test", { ok: false });
  fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.list", {
    ok: true,
    channels: [],
    response_metadata: { next_cursor: "" },
  });
}

describe("slack-sync — cursor decode", () => {
  test("null cursor falls back to default list-phase state", async () => {
    stageListEmpty();
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      null,
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(2);
  });

  test("empty string cursor falls back to default", async () => {
    stageListEmpty();
    const res = await createSlackSyncable(ENSURE_MCP).sync(fixture.createSyncContext("slack"), "");
    expect(res.hasMore).toBe(false);
  });

  test("wrong-prefix cursor falls back to default", async () => {
    stageListEmpty();
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      "nimbus-other:abc",
    );
    expect(res.hasMore).toBe(false);
  });

  test("non-base64 cursor body falls back to default", async () => {
    stageListEmpty();
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      `${CURSOR_PREFIX}!!!not-base64!!!`,
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor decoding to non-object falls back", async () => {
    stageListEmpty();
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      encodeCursor("string-not-object"),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor decoding to array falls back", async () => {
    stageListEmpty();
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      encodeCursor([1, 2, 3]),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with bad phase falls back", async () => {
    stageListEmpty();
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      encodeCursor({ phase: "bogus", floorTs: "0", ids: [], nextIdx: 0, hw: {} }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with non-string floorTs falls back", async () => {
    stageListEmpty();
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      encodeCursor({ phase: "list", floorTs: 42, ids: [], nextIdx: 0, hw: {} }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with empty floorTs falls back", async () => {
    stageListEmpty();
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      encodeCursor({ phase: "list", floorTs: "", ids: [], nextIdx: 0, hw: {} }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with non-string-array ids falls back", async () => {
    stageListEmpty();
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      encodeCursor({ phase: "list", floorTs: "1.0", ids: [1, 2], nextIdx: 0, hw: {} }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with negative nextIdx falls back", async () => {
    stageListEmpty();
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      encodeCursor({ phase: "list", floorTs: "1.0", ids: [], nextIdx: -1, hw: {} }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with non-integer nextIdx falls back", async () => {
    stageListEmpty();
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      encodeCursor({ phase: "list", floorTs: "1.0", ids: [], nextIdx: 1.5, hw: {} }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with non-object hw still decodes (hw defaults to empty)", async () => {
    fixture.fetchMock.respond("POST", "https://slack.com/api/auth.test", { ok: false });
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.history", {
      ok: true,
      messages: [],
      response_metadata: { next_cursor: "" },
    });
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      encodeCursor({
        phase: "history",
        floorTs: "1.0",
        ids: ["C1"],
        nextIdx: 0,
        hw: 42, // non-object -> {} via slackDecodeHighWater
        listCursor: null,
        histCursor: null,
        teamSubdomain: null,
      }),
    );
    expect(res.hasMore).toBe(false);
    expect(res.itemsUpserted).toBe(0);
  });

  test("cursor with hw containing mixed-type values keeps strings, nulls others", async () => {
    fixture.fetchMock.respond("POST", "https://slack.com/api/auth.test", { ok: false });
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.history", {
      ok: true,
      messages: [],
      response_metadata: { next_cursor: "" },
    });
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      encodeCursor({
        phase: "history",
        floorTs: "1.0",
        ids: ["C1"],
        nextIdx: 0,
        hw: { C1: "100.0", C2: 5, C3: null },
        listCursor: null,
        histCursor: null,
        teamSubdomain: null,
      }),
    );
    expect(res.hasMore).toBe(false);
    const bodies = fixture.fetchMock.bodiesFor(
      "POST",
      "https://slack.com/api/conversations.history",
    );
    expect(bodies).toHaveLength(1);
    expect((bodies[0] as Record<string, unknown>)["oldest"]).toBe("100.0");
  });

  test("floorTs is NaN-string -> reset to current depth window", async () => {
    fixture.fetchMock.respond("POST", "https://slack.com/api/auth.test", { ok: false });
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.history", {
      ok: true,
      messages: [],
      response_metadata: { next_cursor: "" },
    });
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      encodeCursor({
        phase: "history",
        floorTs: "not-a-number",
        ids: ["C1"],
        nextIdx: 0,
        hw: {},
        listCursor: null,
        histCursor: null,
        teamSubdomain: null,
      }),
    );
    expect(res.hasMore).toBe(false);
    const bodies = fixture.fetchMock.bodiesFor(
      "POST",
      "https://slack.com/api/conversations.history",
    );
    const body = bodies[0] as Record<string, unknown>;
    expect(typeof body["oldest"]).toBe("string");
    expect(Number(body["oldest"])).not.toBeNaN();
    expect(body["inclusive"]).toBe(true);
  });
});

describe("slack-sync — slackWebApi error shapes", () => {
  test("non-JSON response body parses to ok:false (JSON.parse catch path)", async () => {
    fixture.fetchMock.respondWithText("POST", "https://slack.com/api/auth.test", "not valid json");
    fixture.fetchMock.respondWithText(
      "POST",
      "https://slack.com/api/conversations.list",
      "<html>500</html>",
    );
    await expect(
      createSlackSyncable(ENSURE_MCP).sync(fixture.createSyncContext("slack"), null),
    ).rejects.toThrow(/conversations\.list/);
  });

  test("JSON parses to an array (not an object) treated as ok:false", async () => {
    fixture.fetchMock.respond("POST", "https://slack.com/api/auth.test", [1, 2, 3]);
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.list", {
      ok: true,
      channels: [],
      response_metadata: { next_cursor: "" },
    });
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      null,
    );
    expect(res.hasMore).toBe(false);
  });

  test("HTTP 500 with ok:true in body still treated as ok:false (res.ok gate)", async () => {
    fixture.fetchMock.respond(
      "POST",
      "https://slack.com/api/auth.test",
      { ok: true },
      { status: 500 },
    );
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.list", {
      ok: true,
      channels: [],
      response_metadata: { next_cursor: "" },
    });
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      null,
    );
    expect(res.hasMore).toBe(false);
  });
});

describe("slack-sync — slackTryFillTeamSubdomain", () => {
  test("auth.test ok with valid Slack URL extracts subdomain into permalinks", async () => {
    fixture.fetchMock.respond("POST", "https://slack.com/api/auth.test", {
      ok: true,
      url: "https://acme.slack.com/",
    });
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.list", {
      ok: true,
      channels: [{ id: "C1", is_member: true }],
      response_metadata: { next_cursor: "" },
    });
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.history", {
      ok: true,
      messages: [{ ts: "1700000000.000100", text: "hi", user: "U1" }],
      response_metadata: { next_cursor: "" },
    });

    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);

    const row = fixture.db
      .query<{ url: string | null }, []>("SELECT url FROM item WHERE service = 'slack' LIMIT 1")
      .get();
    expect(row?.url).toBe("https://acme.slack.com/archives/C1/p1700000000000100");
  });

  test("auth.test missing url field -> teamSubdomain stays null -> permalink null", async () => {
    fixture.fetchMock.respond("POST", "https://slack.com/api/auth.test", { ok: true });
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.list", {
      ok: true,
      channels: [{ id: "C1", is_member: true }],
      response_metadata: { next_cursor: "" },
    });
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.history", {
      ok: true,
      messages: [{ ts: "1700000000.000200", text: "hi", user: "U1" }],
      response_metadata: { next_cursor: "" },
    });
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const row = fixture.db
      .query<{ url: string | null }, []>("SELECT url FROM item WHERE service = 'slack' LIMIT 1")
      .get();
    expect(row?.url).toBeNull();
  });

  test("auth.test url has no .slack.com suffix -> teamSub null branch", async () => {
    fixture.fetchMock.respond("POST", "https://slack.com/api/auth.test", {
      ok: true,
      url: "https://example.com/",
    });
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.list", {
      ok: true,
      channels: [],
      response_metadata: { next_cursor: "" },
    });
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      null,
    );
    expect(res.hasMore).toBe(false);
  });

  test("auth.test url is malformed (URL constructor throws) -> teamSubdomain stays null", async () => {
    fixture.fetchMock.respond("POST", "https://slack.com/api/auth.test", {
      ok: true,
      url: "::::not-a-url::::",
    });
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.list", {
      ok: true,
      channels: [],
      response_metadata: { next_cursor: "" },
    });
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      null,
    );
    expect(res.hasMore).toBe(false);
  });

  test("auth.test url is empty string -> early return", async () => {
    fixture.fetchMock.respond("POST", "https://slack.com/api/auth.test", { ok: true, url: "" });
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.list", {
      ok: true,
      channels: [],
      response_metadata: { next_cursor: "" },
    });
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      null,
    );
    expect(res.hasMore).toBe(false);
  });

  test("auth.test url is non-string -> early return", async () => {
    fixture.fetchMock.respond("POST", "https://slack.com/api/auth.test", { ok: true, url: 42 });
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.list", {
      ok: true,
      channels: [],
      response_metadata: { next_cursor: "" },
    });
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      null,
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor carries teamSubdomain -> auth.test is not called", async () => {
    fixture.fetchMock.respond("POST", "https://slack.com/api/conversations.list", {
      ok: true,
      channels: [],
      response_metadata: { next_cursor: "" },
    });
    const res = await createSlackSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("slack"),
      encodeCursor({
        phase: "list",
        floorTs: "1.0",
        ids: [],
        nextIdx: 0,
        hw: {},
        listCursor: null,
        histCursor: null,
        teamSubdomain: "acme",
      }),
    );
    expect(res.hasMore).toBe(false);
    const authCalls = fixture.fetchMock.calls.filter((c) => c.url.includes("auth.test"));
    expect(authCalls).toHaveLength(0);
  });
});
