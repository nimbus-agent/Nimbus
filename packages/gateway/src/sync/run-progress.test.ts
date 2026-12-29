import { describe, expect, test } from "bun:test";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { ProviderRateLimiter } from "./rate-limiter.ts";
import { observedContext, RunProgressBook } from "./run-progress.ts";
import { ctxFor, macrotask } from "./testing/scheduler.coverage.test-helpers.ts";
import type { SyncContext } from "./types.ts";

const ROW = {} as Parameters<SyncContext["upsertItem"]>[0];

function bookAt(start = 1_000): { book: RunProgressBook; at: (ms: number) => void } {
  let now = start;
  return {
    book: new RunProgressBook(() => now),
    at: (ms) => {
      now = ms;
    },
  };
}

describe("RunProgressBook", () => {
  test("a run starts at zero and counts what it saves", () => {
    const { book, at } = bookAt();
    const run = book.begin("jira", "scheduled");
    at(5_000);
    run.saved(3);
    expect(book.read("jira")).toEqual({
      phase: "working",
      startedAt: 1_000,
      itemsSaved: 3,
      lastActivityAt: 5_000,
    });
  });

  test("only a continuation keeps the time and the count", () => {
    const { book, at } = bookAt();
    book.begin("jira", "force").saved(10);
    at(9_000);
    book.begin("jira", "continuation").saved(5);
    expect(book.read("jira")).toMatchObject({ startedAt: 1_000, itemsSaved: 15 });
    book.begin("jira", "force");
    expect(book.read("jira")).toMatchObject({ startedAt: 9_000, itemsSaved: 0 });
  });

  test("a run whose record is gone writes nothing, also when the service runs again", () => {
    const { book } = bookAt();
    const old = book.begin("jira", "force");
    book.clear("jira");
    old.saved(4);
    expect(book.read("jira")).toBeUndefined();
    book.begin("jira", "force");
    old.saved(4);
    old.request().waits(99_000);
    expect(book.read("jira")).toMatchObject({ phase: "working", itemsSaved: 0 });
  });

  test("it waits as long as one of its requests waits, and the end of a wait is a sign of life", () => {
    const { book, at } = bookAt();
    const run = book.begin("jira", "force");
    const [a, b] = [run.request(), run.request()];
    a.waits(200_000);
    b.waits(300_000);
    expect(book.read("jira")).toMatchObject({ phase: "waiting", waitingUntil: 300_000 });
    b.done();
    expect(book.read("jira")).toMatchObject({ phase: "waiting", waitingUntil: 200_000 });
    at(200_000);
    a.done();
    expect(book.read("jira")).toMatchObject({ phase: "working", lastActivityAt: 200_000 });
  });
});

describe("observedContext", () => {
  function observed(): {
    ctx: ReturnType<typeof observedContext>;
    book: RunProgressBook;
    at: (ms: number) => void;
  } {
    const { book, at } = bookAt();
    const base = ctxFor(openMemoryIndexDatabase(), {
      upsertItem: () => undefined,
      writeBatch: (fn) => fn() as never,
      deleteItem: () => undefined,
      itemExists: () => true,
    });
    return { ctx: observedContext(base, book.begin("jira", "force")), book, at };
  }

  test("items of a batch count when it is committed, once also when batches nest", () => {
    const { ctx, book } = observed();
    ctx.writeBatch(() => {
      ctx.upsertItem(ROW);
      ctx.writeBatch(() => ctx.upsertItem(ROW));
      expect(book.read("jira")?.itemsSaved).toBe(0);
    });
    expect(book.read("jira")?.itemsSaved).toBe(2);
    ctx.upsertItem(ROW);
    expect(book.read("jira")?.itemsSaved).toBe(3);
  });

  test("a batch that is rolled back counts nothing, and the next one counts again", () => {
    const { ctx, book } = observed();
    expect(() =>
      ctx.writeBatch(() => {
        ctx.upsertItem(ROW);
        throw new Error("rolled back");
      }),
    ).toThrow("rolled back");
    expect(book.read("jira")?.itemsSaved).toBe(0);
    ctx.writeBatch(() => ctx.upsertItem(ROW));
    expect(book.read("jira")?.itemsSaved).toBe(1);
  });

  test("any other call of the context is a sign of life, not an item", () => {
    const { ctx, book, at } = observed();
    at(7_000);
    ctx.deleteItem("jira", "K-1");
    expect(book.read("jira")).toMatchObject({ lastActivityAt: 7_000, itemsSaved: 0 });
    at(8_000);
    expect(ctx.itemExists("x")).toBe(true);
    expect(book.read("jira")?.lastActivityAt).toBe(8_000);
  });
});

describe("the wait for a service's request limit", () => {
  test("two runs of one provider that both ask both show the wait; one that does not ask does not", async () => {
    const limiter = new ProviderRateLimiter({
      google: { requestsPerMinute: 60_000, burstSize: 9 },
    });
    const book = new RunProgressBook();
    const drive = limiter.observedBy(book.begin("google_drive", "force"));
    const gmail = limiter.observedBy(book.begin("gmail", "force"));
    book.begin("google_calendar", "force");
    limiter.penalise("google", 1_300);
    await macrotask();
    const both = [drive.acquire("google"), gmail.acquire("google")];
    await macrotask();
    expect(book.read("google_drive")?.phase).toBe("waiting");
    expect(book.read("gmail")?.phase).toBe("waiting");
    expect(book.read("google_calendar")?.phase).toBe("working");
    await Promise.all(both);
    expect(book.read("google_drive")?.phase).toBe("working");
    expect(book.read("gmail")?.phase).toBe("working");
  });

  test("a stopped request no longer waits", async () => {
    const limiter = new ProviderRateLimiter();
    const book = new RunProgressBook();
    const jira = limiter.observedBy(book.begin("jira", "force"));
    limiter.penalise("jira", 60_000);
    await macrotask();
    const stop = new AbortController();
    const asked = jira.acquire("jira", 1, stop.signal);
    await macrotask();
    expect(book.read("jira")?.phase).toBe("waiting");
    stop.abort();
    await expect(asked).rejects.toThrow();
    expect(book.read("jira")?.phase).toBe("working");
  });

  test("the ordinary pace of requests is not shown as waiting", async () => {
    const limiter = new ProviderRateLimiter({ google: { requestsPerMinute: 600, burstSize: 1 } });
    const waits: number[] = [];
    await limiter.acquire("google");
    await limiter.acquire("google", 1, undefined, (until) => waits.push(until));
    expect(waits).toEqual([]);
  });
});
