import { afterEach, describe, expect, test } from "bun:test";
import type { SyncContext } from "../../../sync/types.ts";
import {
  createOAuthConnectorTestSetup,
  registerGlobalFetchRestore,
  requestUrlString,
} from "../../../testing/bun-test-support.ts";
import { changesInHistory, fetchGmailHistoryOrReset, resolveDeltaHistoryId } from "./history.ts";

type FetchInput = string | URL | Request;

describe("changesInHistory", () => {
  const held = (...ids: string[]) =>
    ({
      itemExists: (key: string) => ids.some((id) => key === `gmail:${id}`),
    }) as unknown as SyncContext;
  const m = (id: string, labelIds?: string[]) => ({
    message: { id },
    ...(labelIds === undefined ? {} : { labelIds }),
  });

  test("no record, and records without a usable id, ask for nothing", () => {
    expect(changesInHistory(held(), [])).toEqual({ deleted: [], look: [] });
    const empty = [{}, { message: {} }, { message: { id: "" } }];
    const records = [
      { id: "1" },
      { messagesAdded: empty, messagesDeleted: empty, labelsAdded: empty, labelsRemoved: empty },
    ];
    expect(changesInHistory(held(""), records)).toEqual({ deleted: [], look: [] });
  });

  test("a message is named once, whatever number of records name it, and the last one decides", () => {
    const records = [
      { messagesAdded: [m("a"), m("b"), m("c")] },
      { labelsAdded: [m("a", ["STARRED"])], messagesDeleted: [m("b")] },
      { labelsRemoved: [m("a", ["UNREAD"])], messagesDeleted: [m("d")] },
      { messagesAdded: [m("d")] },
    ];
    expect(changesInHistory(held("a"), records)).toEqual({ deleted: ["b"], look: ["a", "c", "d"] });
  });

  test("a label change counts for what we have, and for what leaves spam or the bin", () => {
    const records = [
      { labelsAdded: [m("ours", ["TRASH"]), m("old", ["TRASH"]), m("old2", ["STARRED"])] },
      { labelsRemoved: [m("ours2", ["UNREAD"]), m("old3", ["UNREAD"])] },
      { labelsRemoved: [m("back", ["TRASH"]), m("back2", ["SPAM"])] },
    ];
    expect(changesInHistory(held("ours", "ours2"), records)).toEqual({
      deleted: [],
      look: ["ours", "ours2", "back", "back2"],
    });
  });
});

describe("fetchGmailHistoryOrReset", () => {
  registerGlobalFetchRestore(afterEach);

  // L97 true branch: pageToken is non-null non-empty → included in URL
  test("pageToken provided → included in history URL", async () => {
    let capturedUrl = "";
    globalThis.fetch = (async (input: FetchInput) => {
      capturedUrl = requestUrlString(input);
      return new Response(JSON.stringify({ history: [], historyId: "200" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const result = await fetchGmailHistoryOrReset(ctx, "tok", {
      startHistoryId: "100",
      pageToken: "myPageToken",
    });
    expect(result.kind).toBe("ok");
    expect(capturedUrl).toContain("pageToken=myPageToken");
  });

  // L97 false branch (null): pageToken null → not included
  test("pageToken null → not included in history URL", async () => {
    let capturedUrl = "";
    globalThis.fetch = (async (input: FetchInput) => {
      capturedUrl = requestUrlString(input);
      return new Response(JSON.stringify({ history: [], historyId: "201" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const result = await fetchGmailHistoryOrReset(ctx, "tok", {
      startHistoryId: "100",
      pageToken: null,
    });
    expect(result.kind).toBe("ok");
    expect(capturedUrl).not.toContain("pageToken=");
  });

  // L97 false branch (empty string): pageToken "" → not included
  test("pageToken empty string → not included in history URL", async () => {
    let capturedUrl = "";
    globalThis.fetch = (async (input: FetchInput) => {
      capturedUrl = requestUrlString(input);
      return new Response(JSON.stringify({ history: [], historyId: "202" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const result = await fetchGmailHistoryOrReset(ctx, "tok", {
      startHistoryId: "100",
      pageToken: "",
    });
    expect(result.kind).toBe("ok");
    expect(capturedUrl).not.toContain("pageToken=");
  });

  // L107 true branch: fetch throws with "404" in message → returns { kind: "reset" }
  test("gmailFetchJson throws 404 error → returns reset", async () => {
    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({ error: { code: 404, message: "Not Found" } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const result = await fetchGmailHistoryOrReset(ctx, "tok", {
      startHistoryId: "100",
      pageToken: null,
    });
    expect(result.kind).toBe("reset");
  });

  // L107 false branch: fetch throws non-404 error → rethrows
  test("gmailFetchJson throws non-404 error → rethrows", async () => {
    globalThis.fetch = (async () => {
      return new Response(
        JSON.stringify({ error: { code: 500, message: "Internal Server Error" } }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    await expect(
      fetchGmailHistoryOrReset(ctx, "tok", {
        startHistoryId: "100",
        pageToken: null,
      }),
    ).rejects.toThrow();
  });

  // L107 catch: non-Error thrown value with "404" in its string → reset
  // (covers extractErrorMessage typeof e === "string" branch + includes("404"))
  test("string error containing 404 → returns reset", async () => {
    globalThis.fetch = (async () => {
      throw "Gmail sync failed: 404 history expired" as unknown;
    }) as unknown as typeof fetch;

    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const result = await fetchGmailHistoryOrReset(ctx, "tok", {
      startHistoryId: "100",
      pageToken: null,
    });
    expect(result.kind).toBe("reset");
  });

  // L107 catch: non-Error thrown value NOT containing "404" → rethrows
  test("string error without 404 → rethrows", async () => {
    globalThis.fetch = (async () => {
      throw "some transient failure" as unknown;
    }) as unknown as typeof fetch;

    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    await expect(
      fetchGmailHistoryOrReset(ctx, "tok", {
        startHistoryId: "100",
        pageToken: null,
      }),
    ).rejects.toBe("some transient failure");
  });
});

describe("resolveDeltaHistoryId", () => {
  registerGlobalFetchRestore(afterEach);

  // L123 true branch: candidate is a non-empty string → returned directly
  test("valid candidate → returned without fetching profile", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;

    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const result = await resolveDeltaHistoryId(ctx, "tok", "12345");
    expect(result).toBe("12345");
    expect(fetchCalled).toBe(false);
  });

  // L123 false branch: candidate undefined → fetches profile
  test("candidate undefined → fetches profile historyId", async () => {
    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(
          JSON.stringify({ historyId: "99999", emailAddress: "user@example.com" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const result = await resolveDeltaHistoryId(ctx, "tok", undefined);
    expect(result).toBe("99999");
  });

  // L123 false branch: candidate "" → fetches profile
  test("candidate empty string → fetches profile historyId", async () => {
    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(JSON.stringify({ historyId: "88888" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const result = await resolveDeltaHistoryId(ctx, "tok", "");
    expect(result).toBe("88888");
  });

  // L128 true branch: profile has no historyId → throws
  test("profile missing historyId → throws", async () => {
    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(JSON.stringify({ emailAddress: "user@example.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    await expect(resolveDeltaHistoryId(ctx, "tok", undefined)).rejects.toThrow(
      "Gmail sync failed: history response missing historyId",
    );
  });

  // L128 true branch: profile historyId is empty string → throws
  test("profile historyId empty string → throws", async () => {
    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(JSON.stringify({ historyId: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    await expect(resolveDeltaHistoryId(ctx, "tok", undefined)).rejects.toThrow(
      "Gmail sync failed: history response missing historyId",
    );
  });
});
