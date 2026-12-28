import { afterEach, describe, expect, test } from "bun:test";
import {
  createOAuthConnectorTestSetup,
  registerGlobalFetchRestore,
  requestUrlString,
} from "../../../testing/bun-test-support.ts";
import type { MessagePayload } from "./api.ts";
import {
  extractErrorMessage,
  fetchMessageMetadataOrNullOn404,
  fetchProfile,
  gmailFetchJson,
  headerFrom,
  listQueryForInitial,
  parseHistoryList,
  parseMessagesList,
} from "./api.ts";

type FetchInput = string | URL | Request;

// ---------------------------------------------------------------------------
// listQueryForInitial — pure, no network
// ---------------------------------------------------------------------------
describe("listQueryForInitial", () => {
  test("clamps days below 1 to 1", () => {
    expect(listQueryForInitial(0)).toBe("newer_than:1d");
    expect(listQueryForInitial(-5)).toBe("newer_than:1d");
  });

  test("clamps days above 365 to 365", () => {
    expect(listQueryForInitial(400)).toBe("newer_than:365d");
  });

  test("floors fractional days", () => {
    expect(listQueryForInitial(30.9)).toBe("newer_than:30d");
  });

  test("returns exact day string for valid input", () => {
    expect(listQueryForInitial(7)).toBe("newer_than:7d");
  });
});

// ---------------------------------------------------------------------------
// extractErrorMessage — pure, all branches
// ---------------------------------------------------------------------------
describe("extractErrorMessage", () => {
  test("returns message for Error instances (L84 true branch)", () => {
    expect(extractErrorMessage(new Error("oops"))).toBe("oops");
  });

  test("returns the string itself when e is a string (L87 true branch)", () => {
    // Cast through unknown to satisfy no-any rule
    const thrown: unknown = "something went wrong";
    expect(extractErrorMessage(thrown)).toBe("something went wrong");
  });

  test("returns 'Request failed' for non-Error non-string (L84+L87 false branches)", () => {
    const thrown: unknown = { code: 42 };
    expect(extractErrorMessage(thrown)).toBe("Request failed");

    const thrownNull: unknown = null;
    expect(extractErrorMessage(thrownNull)).toBe("Request failed");

    const thrownNum: unknown = 123;
    expect(extractErrorMessage(thrownNum)).toBe("Request failed");
  });
});

// ---------------------------------------------------------------------------
// headerFrom — pure, branch coverage
// ---------------------------------------------------------------------------
describe("headerFrom", () => {
  test("returns null when payload is undefined (L127 true branch — !Array.isArray)", () => {
    expect(headerFrom(undefined, "Subject")).toBeNull();
  });

  test("returns null when headers is absent from payload (L127 true branch)", () => {
    const payload: MessagePayload = {};
    expect(headerFrom(payload, "Subject")).toBeNull();
  });

  test("returns null when headers is not an array (L127 true branch)", () => {
    // Force a non-array via unknown cast
    const payload = { headers: "bad" } as unknown as MessagePayload;
    expect(headerFrom(payload, "Subject")).toBeNull();
  });

  test("returns null when no matching header found (loop exhausted, L140 null)", () => {
    const payload: MessagePayload = {
      headers: [{ name: "From", value: "a@b.com" }],
    };
    expect(headerFrom(payload, "Subject")).toBeNull();
  });

  test("returns header value when found (case-insensitive)", () => {
    const payload: MessagePayload = {
      headers: [
        { name: "SUBJECT", value: "Hello World" },
        { name: "From", value: "a@b.com" },
      ],
    };
    expect(headerFrom(payload, "subject")).toBe("Hello World");
  });

  test("skips headers where name or value is not a string", () => {
    // h.name undefined, h.value undefined — should be skipped
    const payload = {
      headers: [
        { name: undefined, value: undefined },
        { name: "Subject", value: "Found" },
      ],
    } as unknown as MessagePayload;
    expect(headerFrom(payload, "Subject")).toBe("Found");
  });
});

// ---------------------------------------------------------------------------
// parseMessagesList / parseHistoryList — pure passthrough of asUnknownObjectRecord
// ---------------------------------------------------------------------------
describe("parseMessagesList", () => {
  test("returns empty object for null input", () => {
    expect(parseMessagesList(null)).toEqual({});
  });

  test("returns empty object for array input", () => {
    expect(parseMessagesList([])).toEqual({});
  });

  test("returns parsed object with messages array", () => {
    const input: unknown = { messages: [{ id: "m1" }], nextPageToken: "tok" };
    const result = parseMessagesList(input);
    expect(result.messages).toEqual([{ id: "m1" }]);
    expect(result.nextPageToken).toBe("tok");
  });
});

describe("parseHistoryList", () => {
  test("returns empty object for null input", () => {
    expect(parseHistoryList(null)).toEqual({});
  });

  test("returns object for valid history shape", () => {
    const input: unknown = { history: [], historyId: "999" };
    const result = parseHistoryList(input);
    expect(result.historyId).toBe("999");
  });
});

// ---------------------------------------------------------------------------
// gmailFetchJson + fetchProfile — fetch override tests
// ---------------------------------------------------------------------------
describe("gmailFetchJson", () => {
  registerGlobalFetchRestore(afterEach);

  test("returns json and bytes on 200", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    globalThis.fetch = (async (_input: FetchInput) => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const result = await gmailFetchJson(ctx, "tok", "https://gmail.googleapis.com/test");
    expect((result.json as Record<string, unknown>)["ok"]).toBe(true);
    expect(result.bytes).toBeGreaterThan(0);
  });

  test("throws on non-200 response (covers L101 indirectly via google-sync-shared)", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    globalThis.fetch = (async (_input: FetchInput) => {
      return new Response(JSON.stringify({ error: { code: 500, message: "internal" } }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    await expect(gmailFetchJson(ctx, "tok", "https://gmail.googleapis.com/test")).rejects.toThrow(
      "Gmail sync failed: 500",
    );
  });
});

describe("fetchProfile", () => {
  registerGlobalFetchRestore(afterEach);

  test("returns profile with emailAddress and historyId", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    globalThis.fetch = (async (_input: FetchInput) => {
      return new Response(JSON.stringify({ emailAddress: "user@example.com", historyId: "42" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const profile = await fetchProfile(ctx, "tok");
    expect(profile.emailAddress).toBe("user@example.com");
    expect(profile.historyId).toBe("42");
  });
});

// ---------------------------------------------------------------------------
// fetchMessageMetadataOrNullOn404 — branch coverage (L101 both arms)
// ---------------------------------------------------------------------------
describe("fetchMessageMetadataOrNullOn404", () => {
  registerGlobalFetchRestore(afterEach);

  test("returns null on 404 response (L101 true branch)", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    globalThis.fetch = (async (_input: FetchInput) => {
      return new Response(
        JSON.stringify({ error: { code: 404, message: "Requested entity was not found." } }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const result = await fetchMessageMetadataOrNullOn404(ctx, "tok", "msg-gone");
    expect(result).toBeNull();
  });

  test("rethrows non-404 errors (L101 false branch — throw e)", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    globalThis.fetch = (async (_input: FetchInput) => {
      return new Response(JSON.stringify({ error: { code: 403, message: "Forbidden" } }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    await expect(fetchMessageMetadataOrNullOn404(ctx, "tok", "msg-forbidden")).rejects.toThrow(
      "403",
    );
  });

  test("returns resource on success", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("msg-ok")) {
        return new Response(
          JSON.stringify({
            id: "msg-ok",
            threadId: "th1",
            snippet: "hello",
            internalDate: "1700000000000",
            payload: { headers: [{ name: "Subject", value: "Test" }] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchMessageMetadataOrNullOn404(ctx, "tok", "msg-ok");
    expect(result).not.toBeNull();
    expect(result?.id).toBe("msg-ok");
  });
});
