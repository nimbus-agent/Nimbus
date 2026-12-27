import { expect, test } from "bun:test";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { rowOf, seedLinked } from "../connectors/testing/github-feed-world.ts";
import { buildGithubRowCapabilities } from "./github-row-capabilities.ts";

const ORIGIN = "https://github.com";

test("only the GitHub sync may read whole GitHub rows or ask which need a request", () => {
  const caps = buildGithubRowCapabilities(createMemoryIndexDb(), "gitlab");
  expect(() => caps.storedGithubItem("a/b#1")).toThrow('not available to "gitlab"');
  expect(() => caps.prEnrichCandidates(1, ORIGIN)).toThrow('not available to "gitlab"');
  expect(() => caps.githubOpenRecheckCandidates(1, ORIGIN)).toThrow('not available to "gitlab"');
});

test("a stored row is given whole, and one with unreadable metadata as having none", () => {
  const db = createMemoryIndexDb();
  const caps = buildGithubRowCapabilities(db, "github");
  expect(caps.storedGithubItem("acme/app#1")).toBeNull();
  seedLinked(db, 1, ORIGIN, "acme/app");
  expect(caps.storedGithubItem("acme/app#1")).toMatchObject({
    type: "pr",
    title: "Stored 1",
    body: "Stored body",
    bodyComplete: true,
    url: "https://github.com/acme/app/pull/1",
    pinned: false,
    metadata: { repo: "acme/app", number: 1, state: "open" },
  });
  db.run("UPDATE item SET metadata = '{bad', body = NULL");
  expect(caps.storedGithubItem("acme/app#1")).toMatchObject({ body: "", metadata: {} });
  expect(caps.githubOpenRecheckCandidates(5, ORIGIN)).toEqual([]);
  expect(caps.prEnrichCandidates(5, ORIGIN)).toHaveLength(1);
});

test("candidates left out by the caller do not use up the limit", () => {
  const db = createMemoryIndexDb();
  const caps = buildGithubRowCapabilities(db, "github");
  for (const n of [1, 2, 3]) {
    seedLinked(db, n, ORIGIN, "acme/app", { syncedAt: n, meta: { additions: null } });
  }
  const skip = ["acme/app#1", "acme/app#2"];
  const ids = (rows: { externalId: string }[]): string[] => rows.map((r) => r.externalId);
  expect(ids(caps.githubOpenRecheckCandidates(1, ORIGIN, { skip }))).toEqual(["acme/app#3"]);
  expect(ids(caps.prEnrichCandidates(1, ORIGIN, { skip }))).toEqual(["acme/app#3"]);
  expect(rowOf(db, "acme/app#3").title).toBe("Stored 3");
});
