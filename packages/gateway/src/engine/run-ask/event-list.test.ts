import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../../index/local-index.ts";
import { ensureFullSqlite } from "../../platform/sqlite-runtime.ts";
import type { RunAskParams } from "../run-ask.ts";
import { retrieveForTurn } from "./conversational.ts";
import { eventAnswer } from "./event-list.ts";
import type { ExplainPartial } from "./explain.ts";

ensureFullSqlite();

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 29, 18, 0);
const clock = { nowMs: NOW, zone: "UTC" };
const ITEMS_ENV = "NIMBUS_ASK_CONTEXT_ITEMS";
const ownItems = process.env[ITEMS_ENV];

let db: Database;
let index: LocalIndex;

function add(
  service: string,
  type: string,
  externalId: string,
  metadata: Record<string, unknown> | string,
  changedAt = NOW,
): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, metadata, url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      `${service}:${externalId}`,
      service,
      type,
      externalId,
      `Title of ${externalId}`,
      changedAt,
      NOW + 1,
      typeof metadata === "string" ? metadata : JSON.stringify(metadata),
      `https://${service}.example/${externalId.replace(/[#!]/, "/pull/")}`,
    ],
  );
}

beforeEach(() => {
  delete process.env[ITEMS_ENV];
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  index = new LocalIndex(db);
  // Merged long ago, with a comment of today.
  add("github", "pr", "acme/shop#91", { state: "merged", merged_at: NOW - 60 * DAY });
  add("github", "pr", "acme/shop#95", { state: "merged", merged_at: NOW - 2 * DAY }, NOW - 2 * DAY);
  add("github", "pr", "acme/shop#94", { state: "merged", merged_at: NOW - 3 * DAY }, NOW - 3 * DAY);
  add("gitlab", "pr", "acme/app!7", { state: "merged", merged_at: NOW - DAY }, NOW - DAY);
  add("github", "pr", "acme/shop#96", { state: "open", opened_at_ms: NOW - DAY });
  add("bitbucket", "pr", "acme/old#3", { state: "merged" });
  add("github", "pr", "acme/shop#1", "{broken");
});
afterEach(() => {
  index.close();
  if (ownItems !== undefined) process.env[ITEMS_ENV] = ownItems;
});

const ids = (question: string, services?: string[]) => {
  const answer = eventAnswer(index, question, services, clock);
  return answer?.context?.given.map((item) => item.externalId);
};

describe("a list by the time of an event", () => {
  test("by the merge, not by the last change; no source has to be named", () => {
    expect(ids("Which pull requests were merged in the last week?")).toEqual([
      "acme/app!7",
      "acme/shop#95",
      "acme/shop#94",
    ]);
  });

  test("its line gives the number, the span and what holds no time", () => {
    const answer = eventAnswer(
      index,
      "how many PRs were merged in the last week?",
      undefined,
      clock,
    );
    expect(answer?.line).toBe(
      "_3 indexed pull requests merged since 2026-12-22 18:00 (UTC). " +
        "1 merged pull request holds no time of merging and is not counted here._",
    );
    expect(answer?.context?.text).toContain('"merged":"2026-12-28 18:00"');
    expect(answer?.context?.text).toContain("It is now 2026-12-29 18:00 (UTC)");
    expect(answer?.context?.text).not.toContain("indexed pull requests");
  });

  test("inside the sources and the repository the question names", () => {
    expect(ids("PRs merged in the last week", ["gitlab"])).toEqual(["acme/app!7"]);
    expect(ids("PRs of acme/shop merged in the last week")).toEqual([
      "acme/shop#95",
      "acme/shop#94",
    ]);
  });

  test("the newest is the one opened last", () => {
    expect(ids("What is the newest pull request?")).toEqual(["acme/shop#96"]);
    expect(ids("What was the last merged PR?")?.[0]).toBe("acme/app!7");
  });

  test("the newest of a kind that holds no such time is left to the word search", () => {
    add("github", "issue", "acme/shop#2", { state: "open" });
    expect(eventAnswer(index, "show me the latest issues", undefined, clock)).toBeUndefined();
    expect(eventAnswer(index, "issues opened today", undefined, clock)?.line).toContain(
      "1 issue holds no time of opening",
    );
  });

  test("nothing in the span is said, and nothing else stands in for it", () => {
    const answer = eventAnswer(index, "PRs merged today", undefined, clock);
    expect(answer?.context).toBeUndefined();
    expect(answer?.line).toStartWith(
      "_0 indexed pull requests merged since 2026-12-29 00:00 (UTC).",
    );
  });

  test("more than fit: the number is that of the whole span", () => {
    for (let i = 0; i < 120; i++) {
      add("github", "pr", `acme/big#${String(i)}`, { state: "merged", merged_at: NOW - DAY - i });
    }
    const answer = eventAnswer(index, "PRs merged in the last week", undefined, clock);
    expect(answer?.context?.truncation).toEqual({ shown: 8, total: 123, atLeast: false });
  });

  test("both kinds of incident, and a time written as text is none", () => {
    add("pagerduty", "incident", "P1", { opened_at_ms: NOW - DAY / 4 });
    add("firehydrant", "response_incident", "F1", { started_at: NOW - DAY / 3 });
    add("pagerduty", "incident", "P2", { opened_at_ms: "2026-12-29T10:00:00Z" });
    const answer = eventAnswer(index, "incidents today", undefined, clock);
    expect(answer?.context?.given.map((i) => i.externalId)).toEqual(["P1", "F1"]);
    expect(answer?.line).toContain("1 incident holds no time of opening");
  });

  test("what is still open misses no time of resolution", () => {
    add("jira", "issue", "SHOP-1", { status_category: "todo" });
    add("jira", "issue", "SHOP-2", { status_category: "done", resolved_at_ms: NOW - DAY });
    add("jira", "issue", "SHOP-3", { status_category: "done" });
    add("github", "issue", "acme/shop#2", { state: "open" });
    add("pagerduty", "incident", "P1", { status: "triggered" });
    add("pagerduty", "incident", "P2", { status: "resolved" });
    add("firehydrant", "response_incident", "F1", { started_at: NOW - DAY, resolved_at: null });
    const issues = eventAnswer(index, "issues resolved in the last week", undefined, clock);
    expect(issues?.line).toBe(
      "_1 indexed issue resolved since 2026-12-22 18:00 (UTC). " +
        "1 resolved issue holds no time of resolution and is not counted here._",
    );
    const incidents = eventAnswer(index, "incidents resolved in the last week", undefined, clock);
    expect(incidents?.line).toContain("1 resolved incident holds no time of resolution");
  });

  test("a source whose clock runs a little ahead counts; a time that is none is said", () => {
    add("github", "pr", "acme/shop#97", { state: "merged", merged_at: NOW + 2_000 });
    add("github", "pr", "acme/shop#98", { state: "merged", merged_at: 0 });
    add("github", "pr", "acme/shop#99", { state: "merged", merged_at: NOW + 2 * DAY });
    const answer = eventAnswer(index, "PRs merged in the last hour", undefined, clock);
    expect(answer?.context?.given.map((i) => i.externalId)).toEqual(["acme/shop#97"]);
    expect(answer?.line).toStartWith("_1 indexed pull request merged");
    expect(answer?.line).toContain("3 merged pull requests hold no time of merging");
    expect(ids("What was the last merged PR?")).toEqual([
      "acme/shop#97",
      "acme/app!7",
      "acme/shop#95",
      "acme/shop#94",
      "acme/shop#91",
    ]);
  });

  test("open tickets by their creation", () => {
    add("jira", "issue", "SHOP-1", { status_category: "todo", created_at_ms: NOW - DAY });
    add("jira", "issue", "SHOP-2", { status_category: "done", created_at_ms: NOW - DAY });
    expect(ids("which open tickets were created in the last week?")).toEqual(["SHOP-1"]);
  });
});

describe("by the last change", () => {
  beforeEach(() => {
    add("jira", "issue", "PAY-1", { status_category: "todo" }, NOW - DAY / 2);
    add("jira", "issue", "PAY-2", { status_category: "done" }, NOW - DAY);
    add("jira", "issue", "PAY-3", { status_category: "todo" }, NOW - 5 * DAY);
    // The source gave no date: the writer stored the time of the sync twice.
    add("jira", "issue", "PAY-4", { status_category: "todo" }, NOW + 1);
    // Damaged metadata says nothing against the change.
    add("jira", "issue", "PAY-5", "{broken", NOW - DAY / 4);
    add("linear", "issue", "ENG-1", { status_category: "todo" }, NOW - DAY / 3);
  });

  test("the tickets of this week, the last changed first, without a date of the sync", () => {
    const question = "Which tickets were updated this week?";
    expect(ids(question, ["jira"])).toEqual(["PAY-5", "PAY-1", "PAY-2"]);
    expect(ids(question)).toContain("ENG-1");
    const got = eventAnswer(index, question, ["jira"], clock);
    expect(got?.line).toBe(
      "_3 indexed Jira issues last changed since 2026-12-28 00:00 (UTC). 1 Jira issue holds no time of last change and is not counted here._",
    );
    expect(got?.context?.text).toContain(
      "issues last changed since 2026-12-28 00:00, the time asked about, last changed first",
    );
    expect(ids("Which open tickets were updated this week?", ["jira"])).toEqual(["PAY-1"]);
  });

  test("the first day of the week moves the list", () => {
    const answer = (weekStart: "monday" | "saturday") =>
      eventAnswer(index, "tickets updated last week", ["jira"], { ...clock, weekStart });
    expect(answer("monday")?.context?.given.map((i) => i.externalId)).toEqual(["PAY-3"]);
    expect(answer("saturday")?.line).toContain("since 2026-12-19 00:00 and before 2026-12-26");
  });
});

describe("a whole turn", () => {
  test("the source beside the kind, and the week of the owner's settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-week-"));
    try {
      writeFileSync(join(dir, "nimbus.toml"), '[time]\nweek_start = "sunday"\n');
      const got = await turn("Which Jira tickets were updated this week?", undefined, dir);
      expect(got.sourceScopeLine).toStartWith("_0 indexed Jira issues last changed since ");
      const from = got.sourceScopeLine?.match(/since (\d{4}-\d{2}-\d{2}) 00:00/)?.[1] ?? "";
      expect(new Date(`${from}T00:00:00Z`).getUTCDay()).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const turn = (input: string, atMs?: number, configDir?: string) =>
    retrieveForTurn(
      {
        localIndex: index,
        input,
        paths: { configDir },
        conversationalAgent: {},
        llmRouter: { prefersLocal: () => true, enforcesAirGap: () => true },
      } as unknown as RunAskParams,
      atMs,
      [],
      {} as ExplainPartial,
    );

  test("the list, its line, and no count of the whole index", async () => {
    const at = Date.now() - 1000;
    add("github", "pr", "acme/shop#97", { state: "merged", merged_at: at });
    const got = await turn("How many PRs were merged on GitHub in the last hour?");
    expect(got.localContext?.given.map((i) => i.externalId)).toEqual(["acme/shop#97"]);
    expect(got.sourceScopeLine).toStartWith("_1 indexed GitHub pull request merged since ");
    expect(got.countLine).toBeUndefined();
  });

  test("a source the question insists on is still named", async () => {
    const got = await turn("Use only GitLab: PRs merged in the last hour");
    expect(got.localContext).toBeUndefined();
    expect(got.sourceScopeLine).toContain("0 indexed GitLab pull requests merged since ");
    expect(got.sourceScopeLine).not.toContain("GitLab items were used");
  });

  test("a point-in-time turn gets no list by time", async () => {
    const got = await turn("PRs merged in the last week", NOW);
    expect(got.sourceScopeLine).toBeUndefined();
  });
});
