import { describe, expect, test } from "bun:test";
import { isUnchanged, type ListedPr, listedPr, upsertPullRequest } from "./pull-request-row.ts";
import { ADA, COMPLETED, PULL_REQUEST, rowMemory } from "./testing/pull-request.ts";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const CREATED = Date.parse("2026-12-20T08:00:00.123Z");
const CLOSED = Date.parse("2026-12-28T09:30:00Z");
type Raw = Record<string, unknown>;

function listed(change: Raw = {}, now = NOW): ListedPr {
  const found = listedPr({ ...PULL_REQUEST, ...change }, { org: "Acme", now });
  if (found === null) throw new Error("not read as a pull request");
  return found;
}

/** The row after a list entry and the single answer that followed it, then after a second pair of them. */
function rows() {
  const memory = rowMemory();
  const store = (change: Raw = {}, detail: Raw = {}, now = NOW) => {
    const entry = listed(change, now);
    upsertPullRequest(memory.ctx, { ...PULL_REQUEST, ...change, ...detail }, entry, {
      org: "Acme",
      now,
    });
    const row = memory.row("pr-12");
    if (row === undefined) throw new Error("nothing written");
    return row;
  };
  const stored = () => memory.ctx.itemMetadata("azure_devops:pr-12");
  return { ...memory, store, stored };
}

describe("one pull request", () => {
  test("becomes a row with its names, address, whole text and times", () => {
    const { store, people } = rows();
    const whole = `${"long ".repeat(200)}end`;
    const row = store(
      { description: whole.slice(0, 400) },
      { description: whole, workItemRefs: [{ id: "7" }, { id: "x" }, { id: "9" }] },
    );
    const url = "https://dev.azure.com/Acme/Pay%20Team/_git/API/pullrequest/12";
    expect(row).toMatchObject({
      service: "azure_devops",
      type: "pr",
      externalId: "pr-12",
      title: "Fix the pay page",
      body: whole,
      url,
      canonicalUrl: url,
      modifiedAt: CREATED,
      authorId: "person-guid-ada",
    });
    expect(people).toEqual([
      {
        azureDevopsId: ADA.id,
        canonicalEmail: ADA.uniqueName,
        displayName: ADA.displayName,
      },
    ]);
    expect(row.metadata).toMatchObject({
      ado_project_id: "p-1",
      repo: "acme/pay%20team/api",
      number: 12,
      state: "open",
      state_raw: "active",
      merged: false,
      opened_at_ms: CREATED,
      branch: "feature/pay",
      target_branch: "main",
      draft: false,
      labels: ["urgent"],
      mergeable_state: "clean",
      head_sha: "a".repeat(40),
      changed_at_ms: CREATED,
      work_items: [7, 9],
    });
    expect(row.metadata["merge_commit_sha"]).toBeUndefined();
    expect(row.metadata["merged_at"]).toBeUndefined();
  });

  test("a completed one was merged when it was closed; its merge state says nothing any more", () => {
    const { metadata, modifiedAt } = rows().store({ ...COMPLETED, mergeStatus: "conflicts" });
    expect(metadata).toMatchObject({
      state: "merged",
      merged: true,
      merged_at: CLOSED,
      merge_commit_sha: "b".repeat(40),
    });
    expect(metadata["mergeable_state"]).toBeUndefined();
    expect(modifiedAt).toBe(CLOSED);
  });

  test("an abandoned one was closed and not merged", () => {
    const { metadata, modifiedAt } = rows().store({ ...COMPLETED, status: "abandoned" });
    expect(metadata).toMatchObject({ state: "closed", merged: false });
    expect(metadata["merged_at"]).toBeUndefined();
    expect(metadata["merge_commit_sha"]).toBeUndefined();
    expect(modifiedAt).toBe(CLOSED);
  });

  test("a state nobody knows claims nothing about merging", () => {
    const { metadata } = rows().store({ status: "notSet" });
    expect(metadata["state"]).toBe("unknown");
    expect(metadata["merged"]).toBeUndefined();
  });

  test("a conflict is dirty, and a failed attempt to merge is neither", () => {
    expect(rows().store({ mergeStatus: "conflicts" }).metadata["mergeable_state"]).toBe("dirty");
    expect(rows().store({ mergeStatus: "failure" }).metadata["mergeable_state"]).toBeUndefined();
  });

  test("the branch of a fork is not one of ours", () => {
    const { metadata } = rows().store({ forkSource: { repository: { id: "r-2" } } });
    expect(metadata["branch"]).toBeUndefined();
  });

  test.each([
    [{ pullRequestId: undefined }],
    [{ pullRequestId: 0 }],
    [{ repository: undefined }],
    [{ repository: { id: "r-1", name: "API" } }],
    [{ repository: { name: "API", project: { id: "p-1", name: "Pay" } } }],
  ])("%j is no pull request", (change) => {
    expect(listedPr({ ...PULL_REQUEST, ...change }, { org: "acme", now: NOW })).toBeNull();
  });
});

describe("the time of a pull request", () => {
  const LATER = NOW + 60_000;

  test.each([
    [{ title: "Fix the page" }],
    [{ description: "Another text" }],
    [{ isDraft: true }],
    [{ lastMergeSourceCommit: { commitId: "c".repeat(40) } }],
  ])("%j is a change, seen now", (change) => {
    const { store } = rows();
    store();
    const { modifiedAt, metadata } = store(change, {}, LATER);
    expect(modifiedAt).toBe(LATER);
    expect(metadata["changed_at_ms"]).toBe(LATER);
  });

  test.each([
    [{ mergeStatus: "conflicts" }],
    [{ labels: [] }],
    [{ repository: { id: "r-1", name: "API2", project: { id: "p-1", name: "Pay Team" } } }],
  ])("%j is none", (change) => {
    const { store } = rows();
    store();
    expect(store(change, {}, LATER).modifiedAt).toBe(CREATED);
  });

  test("one opened again changed now, not when it was closed", () => {
    const { store } = rows();
    store({ ...COMPLETED, status: "abandoned" });
    expect(store({}, {}, LATER).modifiedAt).toBe(LATER);
  });
});

describe("whether a list says anything new", () => {
  test("the same entry does not, however long the whole text is", () => {
    const { store, stored } = rows();
    const whole = "x".repeat(900);
    store(
      { description: whole.slice(0, 400) },
      { description: whole, workItemRefs: [{ id: "7" }] },
    );
    expect(isUnchanged(listed({ description: whole.slice(0, 400) }), stored())).toBe(true);
  });

  test("a row written from the single answer alone counts as read too", () => {
    const memory = rowMemory();
    const detail = { ...PULL_REQUEST, description: "x".repeat(900) };
    const at = { org: "Acme", now: NOW };
    upsertPullRequest(memory.ctx, detail, listed({ description: detail.description }), at);
    const stored = memory.ctx.itemMetadata("azure_devops:pr-12");
    expect(isUnchanged(listed({ description: "x".repeat(400) }), stored)).toBe(true);
  });

  test("a list that leaves out what the single answer has does not ask for ever", () => {
    const { store, stored } = rows();
    store({ labels: undefined }, { labels: PULL_REQUEST["labels"] });
    expect(stored()).toContain("urgent");
    expect(isUnchanged(listed({ labels: undefined }), stored())).toBe(true);
  });

  test.each([
    [{ title: "Fix the page" }],
    [{ description: "Another text" }],
    [{ isDraft: true }],
    [{ labels: [] }],
    [{ mergeStatus: "conflicts" }],
    [{ mergeStatus: "failure" }],
    [{ lastMergeSourceCommit: { commitId: "c".repeat(40) } }],
    [{ sourceRefName: "refs/heads/other" }],
    [{ targetRefName: "refs/heads/release" }],
    [{ repository: { id: "r-1", name: "API2", project: { id: "p-1", name: "Pay Team" } } }],
    [{ ...COMPLETED }],
  ])("%j does", (change) => {
    const { store, stored } = rows();
    store();
    expect(isUnchanged(listed(change), stored())).toBe(false);
  });

  test("while Azure DevOps works out the merge again, its last answer stands", () => {
    const { store, stored } = rows();
    store({ mergeStatus: "conflicts" });
    expect(isUnchanged(listed({ mergeStatus: "queued" }), stored())).toBe(true);
    expect(store({ mergeStatus: "notSet", title: "New" }).metadata["mergeable_state"]).toBe(
      "dirty",
    );
  });

  test.each([[null], ["{broken"], ["[]"], ["{}"]])(
    "nothing readable stored (%p): it does",
    (raw) => {
      expect(isUnchanged(listed(), raw)).toBe(false);
    },
  );

  test("a closed one read just after the list said open is stored as closed", () => {
    const { store, stored } = rows();
    const row = store({}, COMPLETED);
    expect(row.metadata).toMatchObject({ state: "merged", merged_at: CLOSED });
    expect(isUnchanged(listed(COMPLETED), stored())).toBe(false);
  });
});
