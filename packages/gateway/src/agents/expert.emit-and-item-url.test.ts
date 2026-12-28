import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { emitExpertBrief, runExpert } from "./expert.ts";

describe("emitExpertBrief", () => {
  test("returns sessionId synchronously and fires expert.briefReady asynchronously", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const notifications: Array<{ method: string; params: unknown }> = [];
    const ctx = {
      db,
      notify: (method: string, params: unknown) => {
        notifications.push({ method, params });
      },
      sessionId: "emit-s1",
    };
    const result = await emitExpertBrief({ topicOrFile: "anything" }, ctx);
    expect(result).toEqual({ sessionId: "emit-s1" });
    // Wait for the async fire-and-forget to settle
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    expect(notifications.some((n) => n.method === "expert.briefReady")).toBe(true);
  });

  test("a configured runner is not called for a brief with no prose to rewrite (non-undefined runner branch)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const notifications: Array<{ method: string; params: unknown }> = [];
    let runnerCalled = false;
    const ctx = {
      db,
      notify: (method: string, params: unknown) => {
        notifications.push({ method, params });
      },
      sessionId: "emit-s2",
      runner: {
        run: async (_prompt: string) => {
          runnerCalled = true;
          return {
            ok: true as const,
            markdown: "# Expert Summary\nLLM output",
            model: "test-model",
            remote: false,
          };
        },
      },
    };
    await emitExpertBrief({ topicOrFile: "anything" }, ctx);
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    expect(runnerCalled).toBe(false);
    expect(notifications.some((n) => n.method === "expert.briefReady")).toBe(true);
  });

  test("fires expert.briefError when runExpert throws (catch branch)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const notifications: Array<{ method: string; params: unknown }> = [];
    const ctx = {
      db,
      notify: (method: string, params: unknown) => {
        notifications.push({ method, params });
      },
      sessionId: "emit-s3",
    };
    // Close the db so the first db.query inside runExpert throws
    db.close();

    const result = await emitExpertBrief({ topicOrFile: "anything" }, ctx);
    expect(result).toEqual({ sessionId: "emit-s3" });
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    const errNote = notifications.find((n) => n.method === "expert.briefError");
    expect(errNote).toBeDefined();
    const params = errNote?.params as Record<string, unknown>;
    expect(params["sessionId"]).toBe("emit-s3");
    expect(typeof params["error"]).toBe("string");
    expect((params["error"] as string).length).toBeGreaterThan(0);
  });
});

describe("runExpert — the itemUrl arm", () => {
  const ISSUE_URL = "https://acme.atlassian.net/browse/PLAT-9";

  function itemArmDb(): Database {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    return db;
  }

  // The whole reason this arm exists. The free-text arm matches titles with `LIKE`, so a
  // second item whose title merely RESEMBLES this one pulls its author in. The item arm
  // answers from edges, so it must not.
  test("answers from graph edges, not from a title match", async () => {
    const db = itemArmDb();
    const t = Date.now();

    db.run("INSERT INTO person (id, display_name) VALUES ('p-dana', 'Dana')");
    db.run("INSERT INTO person (id, display_name) VALUES ('p-rae', 'Rae')");

    upsertIndexedItem(db, {
      service: "jira",
      type: "issue",
      externalId: "PLAT-9",
      title: "Checkout times out",
      bodyPreview: "",
      url: ISSUE_URL,
      modifiedAt: t,
      syncedAt: t,
      authorId: "p-dana",
      metadata: {},
    });

    // A decoy the LIKE-based arm would happily match on title, authored by someone else.
    upsertIndexedItem(db, {
      service: "jira",
      type: "issue",
      externalId: "PLAT-10",
      title: "Checkout times out again",
      bodyPreview: "",
      url: "https://acme.atlassian.net/browse/PLAT-10",
      modifiedAt: t,
      syncedAt: t,
      authorId: "p-rae",
      metadata: {},
    });

    const brief = await runExpert(
      { itemUrl: ISSUE_URL },
      { db, notify: () => {}, sessionId: "expert-item-1" },
    );

    const names = brief.ranked.map((f) => f.displayName);
    expect(names).not.toContain("Rae");
    expect(brief.query.topicOrFile).toBe(ISSUE_URL);
    expect(brief.query.itemUrl).toBe(ISSUE_URL);
  });

  test("an unresolvable itemUrl gaps rather than answering emptily", async () => {
    const db = itemArmDb();
    const brief = await runExpert(
      { itemUrl: "https://acme.atlassian.net/browse/NOPE-1" },
      { db, notify: () => {}, sessionId: "expert-item-2" },
    );
    expect(brief.ranked).toEqual([]);
    expect(brief.gaps.length).toBeGreaterThan(0);
  });

  test("the free-text arm still records only topicOrFile", async () => {
    const db = itemArmDb();
    const brief = await runExpert(
      { topicOrFile: "src/clip.ts" },
      { db, notify: () => {}, sessionId: "expert-item-3" },
    );
    expect(brief.query.topicOrFile).toBe("src/clip.ts");
    expect(brief.query.itemUrl).toBeUndefined();
  });
});

// Placeholder afterEach — no global state is mutated in these tests.
afterEach(() => {});
