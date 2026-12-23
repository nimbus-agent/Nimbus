/** The Okta System Log sync against a fake org: pages, the stored place, failures and what is kept (I73). */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import pino from "pino";
import {
  createOktaSyncable,
  OKTA_MAX_PAGES,
  oktaLogIsBehind,
} from "../../../src/connectors/okta-sync.ts";
import {
  plantForTest,
  unplantForTest,
} from "../../../src/honeytoken/testing/planted.test-helpers.ts";
import {
  eraseIdentityEventsForService,
  identityEventStore,
} from "../../../src/identity-events/store.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import { ProviderRateLimiter } from "../../../src/sync/rate-limiter.ts";
import { buildSyncCapabilities } from "../../../src/sync/sync-capabilities.ts";
import { RateLimitError, type SyncContext, UnauthenticatedError } from "../../../src/sync/types.ts";
import { createMockVault } from "../../../src/vault/mock.ts";

const ORG = "https://acme.okta.com";
const LOGS = `${ORG}/api/v1/logs`;
const NOW = Date.parse("2026-12-23T12:00:00Z");
const DAY = 86_400_000;

class NoWait extends ProviderRateLimiter {
  override async acquire(): Promise<void> {}
}

const event = (uuid: string, over: object = {}) => ({
  uuid,
  published: "2026-12-23T01:00:00.000Z",
  eventType: "user.account.lock",
  actor: { id: "00u1", type: "User", alternateId: "dana@acme.example" },
  client: { ipAddress: "203.0.113.7" },
  ...over,
});

type Answer = (url: URL, init: RequestInit) => Response | Promise<Response>;
const page = (events: unknown, next: string | null, init: ResponseInit = {}): Response =>
  Response.json(events, {
    ...init,
    headers: next === null ? {} : { link: `<${LOGS}?x=1>; rel="self", <${next}>; rel="next"` },
  });

let db: Database;
let asked: { url: URL; init: RequestInit }[];
let logged: string;
let ctx: SyncContext;
const vault = createMockVault();

beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  asked = [];
  logged = "";
  await vault.set("okta.org_url", ORG);
  await vault.set("okta.token", "tok-1");
  ctx = {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, "okta"),
    logger: pino({ level: "trace" }, { write: (line: string) => (logged += line) }),
    rateLimiter: new NoWait(),
    depth: "full",
    sandboxCwd: "",
    credentialFor: () => ({ credential: "personal" }),
    runTeamList: async () => [],
  };
});
afterEach(() => {
  unplantForTest();
  db.close();
});

const syncable = (answer: Answer) =>
  createOktaSyncable({
    ensureOktaMcpRunning: async () => {},
    openStore: (signal) => identityEventStore(db, signal),
    now: () => NOW,
    fetch: async (url, init) => {
      asked.push({ url: new URL(url), init });
      return answer(new URL(url), init);
    },
  });
const stored = () =>
  db.query<{ uuid: string }, []>("SELECT uuid FROM identity_event ORDER BY rowid").all();

/** Page `n` holds one event, `last` and later are empty. */
const paged =
  (last: number): Answer =>
  (url) => {
    const n = Number(url.searchParams.get("after") ?? "0");
    return page(n >= last ? [] : [event(`u${String(n)}`)], `${LOGS}?after=${String(n + 1)}`);
  };

describe("a pass", () => {
  test("the first reads seven days, follows the next pages, and ends on an empty one", async () => {
    const out = await syncable(paged(2)).sync(ctx, null);
    expect(stored()).toEqual([{ uuid: "u0" }, { uuid: "u1" }]);
    expect(out).toMatchObject({ hasMore: false, itemsUpserted: 0 });
    expect(oktaLogIsBehind(out.cursor)).toBe(false);
    const first = asked[0];
    expect(first?.url.searchParams.get("since")).toBe(new Date(NOW - 7 * DAY).toISOString());
    expect(first?.url.searchParams.get("until")).toBeNull();
    expect(first?.url.searchParams.get("sortOrder")).toBe("ASCENDING");
    expect(first?.init).toMatchObject({
      redirect: "manual",
      headers: { Authorization: "SSWS tok-1" },
    });
    expect(asked).toHaveLength(3);
  });

  test("the next one goes on from the stored page, and an event seen twice is one row", async () => {
    const { cursor } = await syncable(paged(1)).sync(ctx, null);
    asked = [];
    await syncable(() => page([], `${LOGS}?after=9`)).sync(ctx, cursor);
    expect(asked.map((a) => a.url.search)).toEqual(["?after=2"]);
    await syncable(paged(1)).sync(ctx, null);
    expect(stored()).toHaveLength(1);
  });

  test("one that is cut keeps its place, says so and asks to go on", async () => {
    const cut = await syncable(paged(OKTA_MAX_PAGES + 3)).sync(ctx, null);
    expect(cut).toMatchObject({ hasMore: true, truncated: "okta_page_cap" });
    expect(oktaLogIsBehind(cut.cursor)).toBe(true);
    const rest = await syncable(paged(OKTA_MAX_PAGES + 3)).sync(ctx, cut.cursor);
    expect(stored()).toHaveLength(OKTA_MAX_PAGES + 3);
    expect(oktaLogIsBehind(rest.cursor)).toBe(false);
  });

  test.each([400, 404, 410])("a stored place refused with %i is found again by time", async (s) => {
    const { cursor } = await syncable(paged(1)).sync(ctx, null);
    asked = [];
    await syncable((url) =>
      url.searchParams.has("after") && asked.length === 1
        ? new Response("no", { status: s })
        : page([], `${LOGS}?after=1`),
    ).sync(ctx, cursor);
    expect(asked[1]?.url.searchParams.get("since")).toBe(new Date(NOW - 3_600_000).toISOString());
    expect(logged).toContain("the stored place in the system log was refused");
  });

  test("another organisation starts anew, without the rows of the first", async () => {
    const { cursor } = await syncable(paged(1)).sync(ctx, null);
    await vault.set("okta.org_url", "https://other.okta.com/");
    asked = [];
    await syncable(() =>
      Response.json([], { headers: { link: `<https://other.okta.com/api/v1/logs>; rel="next"` } }),
    ).sync(ctx, cursor);
    expect(asked[0]?.url.origin).toBe("https://other.okta.com");
    expect(asked[0]?.url.searchParams.has("since")).toBe(true);
    expect(stored()).toEqual([]);
  });

  test("the rows of a first pass that failed half-way go with a change of organisation", async () => {
    const half = syncable((url) =>
      url.searchParams.has("after")
        ? new Response("", { status: 500 })
        : page([event("u0")], `${LOGS}?after=1`),
    );
    await expect(half.sync(ctx, null)).rejects.toThrow();
    expect(stored()).toHaveLength(1);
    await vault.set("okta.org_url", "https://other.okta.com");
    await syncable(() =>
      Response.json([], { headers: { link: `<https://other.okta.com/api/v1/logs>; rel="next"` } }),
    ).sync(ctx, null);
    expect(stored()).toEqual([]);
  });

  test("a full read again keeps this organisation's rows", async () => {
    await syncable(paged(2)).sync(ctx, null);
    await syncable(paged(0)).sync(ctx, null);
    expect(stored()).toHaveLength(2);
  });

  test("a row that names no organisation is this one's only when the cursor is", async () => {
    const { cursor } = await syncable(paged(1)).sync(ctx, null);
    const unnamed = () => db.run("UPDATE identity_event SET origin = NULL");
    unnamed();
    await syncable(paged(0)).sync(ctx, cursor);
    expect(stored()).toHaveLength(1);
    unnamed();
    await syncable(paged(0)).sync(ctx, null);
    expect(stored()).toEqual([]);
  });
});

describe("what fails is a failed sync", () => {
  const failure = async (answer: Answer): Promise<unknown> =>
    syncable(answer)
      .sync(ctx, null)
      .then(
        () => undefined,
        (e: unknown) => e,
      );

  test.each([
    ["the server fails", () => new Response("x", { status: 500 }), "HTTP 500"],
    ["a redirect", () => Response.redirect("https://evil.example/"), "HTTP 302"],
    ["not JSON", () => new Response("<html>"), "could not be read"],
    ["not a list", () => page({ a: 1 }, `${LOGS}?after=1`), "could not be read"],
    ["no next page", () => page([], null), "no next page of its own"],
    ["a next page elsewhere", () => page([], "https://evil.example/api/v1/logs"), "of its own"],
    ["a next page that is not the log", () => page([], `${ORG}/api/v1/users`), "of its own"],
    ["a next page that is no address", () => page([], "::"), "of its own"],
  ] as const)("%s", async (_what, answer, says) => {
    expect(String(await failure(answer))).toContain(says);
  });

  test("a refused token, and a rate limit with Okta's own time", async () => {
    for (const status of [401, 403]) {
      expect(await failure(() => new Response("", { status }))).toBeInstanceOf(
        UnauthenticatedError,
      );
    }
    const reset = Math.floor(Date.now() / 1000) + 600;
    const limited = await failure(
      () => new Response("", { status: 429, headers: { "x-rate-limit-reset": String(reset) } }),
    );
    expect(limited).toBeInstanceOf(RateLimitError);
    expect((limited as RateLimitError).retryAfter.getTime()).toBe(reset * 1000);
    const unsaid = await failure(() => new Response("", { status: 429 }));
    expect((unsaid as RateLimitError).retryAfter.getTime()).toBeLessThan(Date.now() + 61_000);
  });

  test("an address the token must not go to, and no credentials", async () => {
    await vault.set("okta.org_url", "http://acme.okta.com");
    expect(String(await failure(paged(1)))).toContain("okta.org_url is not the bare https address");
    await vault.set("okta.org_url", "");
    expect(await failure(paged(1))).toBeUndefined();
    expect(asked).toEqual([]);
  });
});

describe("where the events are (I73)", () => {
  test("in no item, no search text and no log line", async () => {
    await syncable(paged(2)).sync(ctx, null);
    for (const table of ["item", "embedding_chunk", "person"]) {
      expect(db.query(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
    expect(logged).not.toContain("dana@acme.example");
    expect(logged).not.toContain("203.0.113.7");
    expect(logged).not.toContain("tok-1");
  });

  test("a planted decoy typed as a user name is reported and not kept (I69)", async () => {
    const decoy = plantForTest();
    let first = true;
    await syncable(() => {
      const actor = { id: "x", type: "User", alternateId: decoy.github };
      const events = first ? [event("u", { actor })] : [];
      first = false;
      return page(events, `${LOGS}?after=1`);
    }).sync(ctx, null);
    expect(db.query("SELECT actor_login AS login FROM identity_event").get()).toEqual({
      login: "[REDACTED]",
    });
    expect(decoy.sightings()).toMatchObject([{ place: "index", detail: "okta" }]);
  });

  test("removing Okta ends a run in flight and takes the rows; a later run works", async () => {
    await syncable(paged(1)).sync(ctx, null);
    eraseIdentityEventsForService(db, "github");
    expect(stored()).toHaveLength(1);

    const held = Promise.withResolvers<Response>();
    const s = syncable(() => held.promise);
    const run = s.sync(ctx, null).then(
      () => "ended",
      (e: unknown) => String(e),
    );
    await Bun.sleep(1);
    const removed = s.abortForRemoval?.();
    held.resolve(page([event("late")], `${LOGS}?after=1`));
    await removed;
    eraseIdentityEventsForService(db, "okta");
    expect(await run).toContain("AbortError");
    expect(stored()).toEqual([]);
    expect((await syncable(paged(1)).sync(ctx, null)).hasMore).toBe(false);
  });

  test("erasing the events in mid-run ends the run, and the next one begins from the first day", async () => {
    const s = syncable((url) => {
      if (url.searchParams.get("after") === "1") eraseIdentityEventsForService(db, "okta");
      return paged(2)(url, {});
    });
    const out = await s.sync(ctx, null);
    expect(out).toMatchObject({ cursor: null, hasMore: false });
    expect(stored()).toEqual([]);
    await syncable(paged(1)).sync(ctx, out.cursor);
    expect(stored()).toEqual([{ uuid: "u0" }]);
  });
});
