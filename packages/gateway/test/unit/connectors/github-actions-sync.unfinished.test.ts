import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { askAgainAfterMs } from "../../../src/connectors/github-actions-sync/unfinished.ts";
import { Bench, DAY, FOREIGN, HOUR, MINUTE, T0 } from "./github-actions-sync.fake-github.ts";

/** A repository of the owner's: its list shows 30 runs, and the stored one is not among them. */
const OWN = "me/app";
let b: Bench;
beforeEach(async () => {
  b = await Bench.open();
  b.github.permissions[OWN] = { push: true };
});
afterEach(() => b.close());

const asked = (id: number): number => b.github.count(`/actions/runs/${String(id)}`);
const running = (id: number, more: object = {}): void =>
  b.store({ id, full: OWN, conclusion: "running", ...more });

describe("stored runs that had not ended", () => {
  test("one that ended since gets its end, however old it is", async () => {
    running(1, { createdMs: T0 - 40 * DAY, syncedMs: T0 - 30 * DAY });
    b.github.runs = [{ id: 1, full: OWN, conclusion: "failure", createdMs: T0 - 40 * DAY }];
    const res = await b.sync();
    expect(b.conclusionOf(1, OWN)).toBe("failure");
    expect(res.itemsUpserted).toBe(1);
    await b.sync(T0 + 30 * DAY);
    expect(asked(1)).toBe(1);
  });

  test("one still waiting is asked for less often the older it is", async () => {
    expect([MINUTE, 2 * HOUR, 2 * DAY, 9 * DAY].map(askAgainAfterMs)).toEqual([
      5 * MINUTE,
      30 * MINUTE,
      6 * HOUR,
      7 * DAY,
    ]);
    running(1, { createdMs: T0 - 2 * DAY, syncedMs: T0 - 7 * HOUR });
    b.github.runs = [
      { id: 1, full: OWN, status: "waiting", conclusion: null, createdMs: T0 - 2 * DAY },
    ];
    // Not in the list any more, so only the question about it can move it on.
    b.github.overrides = [{ match: "/actions/runs?", status: 200, body: { workflow_runs: [] } }];
    for (let m = 0; m < 5 * 60; m += 5) await b.sync(T0 + m * MINUTE);
    expect(asked(1)).toBe(1);
    await b.sync(T0 + 6 * HOUR);
    expect(asked(1)).toBe(2);
  });

  test("one that is gone is removed, when the repository itself can be read", async () => {
    running(1);
    const res = await b.sync();
    expect(b.stored(OWN)).toEqual([]);
    expect(res.itemsDeleted).toBe(1);
  });

  test("a missing run proves nothing when the repository cannot be read", async () => {
    b.github.permissions = {};
    running(1);
    await b.sync();
    expect(b.stored(OWN)).toEqual([1]);
  });

  test.each([500, 403, 0])("an answer of %d changes nothing and waits an hour", async (status) => {
    running(1);
    b.github.overrides = [{ match: "/actions/runs/1", status }];
    await b.sync();
    await b.sync(T0 + 55 * MINUTE);
    expect(asked(1)).toBe(1);
    expect(b.conclusionOf(1, OWN)).toBe("running");
    b.github.overrides = [];
    b.github.runs = [{ id: 1, full: OWN }];
    await b.sync(T0 + 61 * MINUTE);
    expect(b.conclusionOf(1, OWN)).toBe("success");
  });

  test("an answer about another run changes nothing", async () => {
    running(1);
    b.github.overrides = [{ match: "/actions/runs/1", status: 200, body: { id: 2 } }];
    await b.sync();
    expect(b.conclusionOf(1, OWN)).toBe("running");
  });

  test("25 in a pass, a pass every five minutes, longest not asked for first", async () => {
    for (let i = 1; i <= 60; i++) running(i, { syncedMs: T0 - DAY + i * MINUTE });
    b.github.runs = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, full: OWN }));
    b.github.overrides = [{ match: "/actions/runs?", status: 200, body: { workflow_runs: [] } }];
    await b.sync();
    expect(b.github.count("/actions/runs/")).toBe(25);
    expect(asked(25)).toBe(1);
    expect(asked(26)).toBe(0);
    await b.sync(T0 + 4 * MINUTE);
    expect(b.github.count("/actions/runs/")).toBe(25);
    await b.sync(T0 + 5 * MINUTE);
    await b.sync(T0 + 10 * MINUTE);
    expect(b.github.count("/actions/runs/")).toBe(60);
  });

  test("the question whether a repository is readable counts in the 25", async () => {
    for (let i = 1; i <= 25; i++) running(i, { syncedMs: T0 - DAY + i * MINUTE });
    b.github.permissions[OWN] = { push: true };
    b.github.runs = Array.from({ length: 24 }, (_, i) => ({ id: i + 1, full: OWN }));
    b.github.overrides = [{ match: "/actions/runs?", status: 200, body: { workflow_runs: [] } }];
    await b.sync();
    expect(b.github.count(`/repos/${OWN}`) - b.github.count(`${OWN}/actions/runs?`)).toBe(25);
    expect(b.stored(OWN)).toHaveLength(25);
    await b.sync(T0 + 5 * MINUTE);
    expect(b.stored(OWN)).toHaveLength(24);
  });

  test("a repository that keeps failing does not hold up another", async () => {
    for (let i = 1; i <= 40; i++) {
      b.store({ id: i, full: "bad/repo", conclusion: "running", syncedMs: T0 - 9 * DAY });
    }
    running(100);
    b.github.runs = [{ id: 100, full: OWN }];
    b.github.overrides = [{ match: "/repos/bad/repo", status: 500 }];
    await b.sync();
    expect(b.github.count("/repos/bad/repo/actions/runs/")).toBe(5);
    expect(b.conclusionOf(100, OWN)).toBe("success");
  });

  test("runs that keep failing are asked for again only when their wait is over, however many", async () => {
    for (let i = 0; i < 300; i++) {
      const full = `bad/repo-${String(Math.floor(i / 4))}`;
      b.store({ id: i + 1, full, conclusion: "running", syncedMs: T0 - 9 * DAY });
    }
    b.github.overrides = [{ match: "/repos/bad/", status: 500 }];
    for (let pass = 0; pass < 12; pass++) await b.sync(T0 + pass * 5 * MINUTE);
    const urls = b.github.calls.map((c) => c.url).filter((u) => u.includes("/actions/runs/"));
    expect(urls).toHaveLength(300);
    expect(new Set(urls).size).toBe(300);
  });

  test("a run that failed before does not come ahead of one not asked for since", async () => {
    for (let i = 0; i < 25; i++) {
      const full = `bad/repo-${String(Math.floor(i / 5))}`;
      b.store({ id: i + 1, full, conclusion: "running", syncedMs: T0 - 9 * DAY });
    }
    running(100, { createdMs: T0 - 3 * DAY, syncedMs: T0 - 10 * MINUTE });
    b.github.runs = [{ id: 100, full: OWN }];
    b.github.overrides = [
      { match: "/repos/bad/", status: 500 },
      { match: "/actions/runs?", status: 200, body: { workflow_runs: [] } },
    ];
    await b.sync();
    expect(asked(100)).toBe(0);
    await b.sync(T0 + 6 * 60 * MINUTE);
    expect(b.conclusionOf(100, OWN)).toBe("success");
  });

  test("a rate limit ends the pass and is not held against the run", async () => {
    running(1);
    running(2);
    b.github.overrides = [
      { match: "/actions/runs/", status: 429, headers: { "retry-after": "0" } },
    ];
    await b.sync();
    expect(b.github.count("/actions/runs/")).toBe(1);
    expect(b.penalties).toEqual([60_000]);
  });

  test("a plain refusal without rate-limit marks holds up nothing", async () => {
    running(1, { syncedMs: T0 - DAY });
    running(2);
    b.github.runs = [{ id: 2, full: OWN }];
    const real = b.github.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
      String(input).endsWith("/runs/1")
        ? new Response("no", { status: 403 })
        : real(input, init)) as typeof globalThis.fetch;
    await b.sync();
    expect(b.penalties).toEqual([]);
    expect(b.conclusionOf(2, OWN)).toBe("success");
  });

  test("rows of another instance, or without a usable id, are never asked for", async () => {
    running(1, { url: `https://ghe.example.com/${OWN}/actions/runs/1` });
    running(2);
    running(3);
    for (const [id, broken] of [
      [2, "x"],
      [3, ""],
    ]) {
      b.fixture.db.run("UPDATE item SET external_id = ? WHERE external_id = ?", [
        `${OWN}#run-${String(broken)}`,
        `${OWN}#run-${String(id)}`,
      ]);
    }
    await b.sync();
    expect(b.github.count("/actions/runs/")).toBe(0);
  });

  test("nothing is asked about a repository whose removal is not over", async () => {
    b.github.pulls[FOREIGN] = [{ branch: "mine" }];
    for (let i = 1; i <= 3; i++) b.store({ id: i, conclusion: "running" });
    await b.sync();
    expect(b.stored()).toEqual([]);
    expect(b.github.count(`${FOREIGN}/actions/runs/`)).toBe(0);
  });
});
