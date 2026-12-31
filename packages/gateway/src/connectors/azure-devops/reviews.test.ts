import { describe, expect, test } from "bun:test";
import { listedPr } from "./pull-request-row.ts";
import { storeReviews } from "./reviews.ts";
import { ADA, PULL_REQUEST, rowMemory } from "./testing/pull-request.ts";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const LATER = NOW + 60_000;
const BOB = { id: "guid-bob", displayName: "Bob" };

function reviews() {
  const memory = rowMemory();
  const store = (reviewers: unknown, now = NOW, change: Record<string, unknown> = {}) => {
    const entry = { ...PULL_REQUEST, ...change, reviewers };
    const listed = listedPr(entry, { org: "acme", now });
    if (listed === null) throw new Error("not read as a pull request");
    storeReviews(memory.ctx, entry, listed, now);
  };
  return { ...memory, store, of: (id: string) => memory.row(`pr-12#reviewer-${id}`) };
}

describe("the votes on a pull request", () => {
  test.each([
    [10, "approved"],
    [5, "approved"],
    [-5, "changes_requested"],
    [-10, "changes_requested"],
  ])("%d is %s", (vote, state) => {
    const { store, of } = reviews();
    store([{ ...ADA, vote }]);
    const url = "https://dev.azure.com/acme/Pay%20Team/_git/API/pullrequest/12";
    expect(of("guid-ada")).toMatchObject({
      service: "azure_devops",
      type: "reviewer_state",
      title: "Review state on acme/pay%20team/api!12",
      url,
      canonicalUrl: url,
      modifiedAt: NOW,
      authorId: "person-guid-ada",
      parentItemId: "azure_devops:pr-12",
      metadata: {
        ado_project_id: "p-1",
        repo: "acme/pay%20team/api",
        number: 12,
        reviewer_id: "guid-ada",
        state,
        author_name: "Ada Lovelace",
      },
    });
  });

  test("nobody's: no vote yet, a group, a reviewer without an id", () => {
    const { store, written } = reviews();
    store([
      { ...ADA, vote: 0 },
      { ...BOB, vote: 10, isContainer: true },
      { vote: 10 },
      { ...BOB },
      "x",
    ]);
    expect(written).toEqual([]);
  });

  test("the same vote is not written again, a changed one has the time it was seen", () => {
    const { store, of, written } = reviews();
    store([{ ...ADA, vote: 5 }]);
    store([{ ...ADA, vote: 10 }], LATER);
    expect(written).toHaveLength(1);
    store([{ ...ADA, vote: -5 }], LATER);
    expect(of("guid-ada")?.modifiedAt).toBe(LATER);
  });

  test("a renamed repository is written, and the vote keeps its time", () => {
    const { store, of } = reviews();
    store([{ ...ADA, vote: 10 }]);
    store([{ ...ADA, vote: 10 }], LATER, {
      repository: { id: "r-1", name: "Web", project: { id: "p-1", name: "Pay Team" } },
    });
    expect(of("guid-ada")).toMatchObject({
      modifiedAt: NOW,
      metadata: { repo: "acme/pay%20team/web" },
    });
  });

  test("a vote taken back and a reviewer taken off are removed", () => {
    const { store, of } = reviews();
    store([
      { ...ADA, vote: 10 },
      { ...BOB, vote: 10 },
    ]);
    store([{ ...ADA, vote: 0 }], LATER);
    expect(of("guid-ada")).toBeUndefined();
    expect(of("guid-bob")).toBeUndefined();
  });

  test("an entry without a list of reviewers changes nothing", () => {
    const { store, of } = reviews();
    store([{ ...ADA, vote: 10 }]);
    store(undefined, LATER);
    expect(of("guid-ada")).toBeDefined();
  });
});
