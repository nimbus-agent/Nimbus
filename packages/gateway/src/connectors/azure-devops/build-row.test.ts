import { describe, expect, test } from "bun:test";
import { buildExternalId, isSameBuild, listedBuild, upsertBuild } from "./build-row.ts";
import {
  AZURE_PULL_REQUEST_BUILD,
  azureCode,
  BUILD,
  BUILD_PLACE,
  PULL_REQUEST_BUILD,
} from "./testing/build.ts";
import { ADA, rowMemory } from "./testing/pull-request.ts";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const GUID = "11111111-2222-3333-4444-555555555555";

function row(change: Record<string, unknown> = {}) {
  const listed = listedBuild({ ...BUILD, ...change }, BUILD_PLACE);
  if (listed === null) throw new Error("not a build");
  const memory = rowMemory();
  upsertBuild(memory.ctx, listed, NOW);
  const written = memory.row(listed.externalId);
  if (written === undefined) throw new Error("nothing was written");
  return { ...written, listed, people: memory.people };
}
const meta = (change: Record<string, unknown> = {}) => row(change).metadata;

describe("the row of a build", () => {
  test("says which pipeline ran what, where and when", () => {
    const { listed, people, metadata, ...written } = row();
    expect(written).toMatchObject({
      service: "azure_devops",
      type: "ci_run",
      externalId: "p-1/build-501",
      title: "Deploy shop #20261230.4",
      bodyPreview: "",
      url: "https://dev.azure.com/acme/Pay%20Team/_build/results?buildId=501",
      canonicalUrl: "https://dev.azure.com/acme/Pay%20Team/_build/results?buildId=501",
      modifiedAt: Date.parse("2026-12-30T10:00:00.123Z"),
      syncedAt: NOW,
    });
    expect(metadata).toEqual({
      conclusion: "success",
      conclusion_raw: "succeeded",
      branch: "main",
      repo: "Acme/Shop",
      workflow_name: "Pay Team/Release/Shop/Deploy shop",
      head_sha: "a".repeat(40),
      meta_v: 1,
      build_number: "20261230.4",
      build_status: "completed",
      reason: "individualCI",
      tags: ["prod"],
      queued_at_ms: Date.parse("2026-12-30T10:00:00.123Z"),
      started_at_ms: Date.parse("2026-12-30T10:01:00Z"),
      finished_at_ms: Date.parse("2026-12-30T10:09:00.5Z"),
      ado_project_id: "p-1",
      ado_project: "Pay Team",
      ado_pipeline: "p-1/7",
      ado_seen: listed.seen,
    });
    expect(people).toEqual([
      { azureDevopsId: ADA.id, canonicalEmail: ADA.uniqueName, displayName: ADA.displayName },
    ]);
    expect(listed).toMatchObject({
      id: 501,
      isRunning: false,
      finishedMs: Date.parse("2026-12-30T10:09:00.5Z"),
    });
  });

  test("stores nothing that may hold a secret", () => {
    const { people: _people, ...all } = row({ ...PULL_REQUEST_BUILD });
    expect(JSON.stringify(all)).not.toContain("SECRET");
  });

  test.each([
    ["inProgress", undefined, "running", "inProgress"],
    ["notStarted", undefined, "running", "notStarted"],
    ["cancelling", undefined, "running", "cancelling"],
    ["postponed", undefined, "running", "postponed"],
  ])("%s: running, and found again by its mark", (status, result, conclusion, raw) => {
    const stored = meta({ status, result, finishTime: undefined });
    expect(stored).toMatchObject({ conclusion, conclusion_raw: raw, ado_running: "p-1/501" });
  });

  test.each([
    ["failed", "failure"],
    ["canceled", "cancelled"],
    ["partiallySucceeded", "unknown"],
    ["none", "unknown"],
  ])("%s is %s, and no longer running", (result, conclusion) => {
    const stored = meta({ result });
    expect(stored).toMatchObject({ conclusion, conclusion_raw: result });
    expect(stored).not.toHaveProperty("ado_running");
  });

  test.each([
    ["\\", "Pay Team/Deploy shop"],
    [undefined, "Pay Team/Deploy shop"],
    ["\\Release", "Pay Team/Release/Deploy shop"],
  ])("a pipeline in the folder %p is %s", (path, name) => {
    expect(meta({ definition: { id: 7, name: "Deploy shop", path } })["workflow_name"]).toBe(name);
  });

  test("without a number the id stands in its title, and a long title is cut", () => {
    expect(row({ buildNumber: undefined }).title).toBe("Deploy shop #501");
    expect(row({ buildNumber: "9".repeat(600) }).title).toHaveLength(512);
  });

  test.each([
    [{ queueTime: undefined }, "2026-12-30T10:01:00Z"],
    [{ queueTime: undefined, startTime: undefined }, "2026-12-30T10:09:00.5Z"],
    [{ queueTime: undefined, startTime: undefined, finishTime: undefined }, "2026-12-30T12:00:00Z"],
  ])("its time without %p", (change, time) => {
    expect(row(change).modifiedAt).toBe(Date.parse(time));
  });

  test("at most twenty tags, none of them long", () => {
    const tags = ["x".repeat(101), ...Array.from({ length: 30 }, (_, i) => `t${String(i)}`), 7];
    expect(meta({ tags })["tags"]).toHaveLength(20);
    expect(meta({ tags: undefined })["tags"]).toEqual([]);
  });

  test.each([
    ["a service account", { id: "g", displayName: "Build Service", uniqueName: "guid" }],
    ["nobody", undefined],
  ])("%s is no author", (_name, requestedFor) => {
    const { authorId, people } = row({ requestedFor });
    expect([authorId, people]).toEqual([null, []]);
  });
});

describe("the repository a build is of", () => {
  test.each([
    ["https://github.com/acme/shop", "acme/shop"],
    ["https://github.com/acme/shop.git", "acme/shop"],
    ["https://ghe.acme.com/acme/shop", undefined],
    ["http://github.com/acme/shop", undefined],
    ["https://github.com/acme", undefined],
    ["https://github.com/acme/shop/tree", undefined],
    ["no address", undefined],
    [undefined, undefined],
  ])("GitHub, %p: %p", (url, repo) => {
    expect(meta({ repository: { type: "GitHub", id: "acme/shop", url } })["repo"]).toBe(
      repo as never,
    );
  });

  test.each([
    ["https://dev.azure.com/acme/Pay%20Team/_git/API", "acme/pay%20team/api"],
    ["https://acme@dev.azure.com/acme/Pay%20Team/_git/API", "acme/pay%20team/api"],
    ["https://acme.visualstudio.com/Other/_git/API", "acme/other/api"],
    [`https://dev.azure.com/acme/${GUID}/_git/API`, "acme/shared%20code/api"],
    [
      `https://dev.azure.com/acme/${GUID}/_git/99999999-2222-3333-4444-555555555555`,
      "acme/shared%20code/api",
    ],
    ["https://dev.azure.com/acme/22222222-2222-3333-4444-555555555555/_git/API", undefined],
    ["https://dev.azure.com/other/Pay/_git/API", undefined],
    ["https://dev.azure.com/acme/Pay/elsewhere", undefined],
    [undefined, "acme/pay%20team/api"],
  ])("Azure Repos, %p: %p", (url, repo) => {
    expect(meta(azureCode(url))["repo"]).toBe(repo as never);
  });

  test("Azure Repos without an address and without a name", () => {
    expect(meta(azureCode(undefined, ""))).not.toHaveProperty("repo");
  });

  test.each(["Bitbucket", "GitHubEnterprise", "Git", undefined])("%p: none", (type) => {
    const url = "https://github.com/acme/shop";
    expect(meta({ repository: { type, id: "acme/shop", url } })).not.toHaveProperty("repo");
  });
});

describe("the branch and the commit", () => {
  const forked = (isFork: string) => ({
    ...PULL_REQUEST_BUILD,
    triggerInfo: {
      ...PULL_REQUEST_BUILD.triggerInfo,
      "pr.sourceBranch": "main",
      "pr.isFork": isFork,
    },
  });

  test("a pull request's are its own, not those of the made-up merge", () => {
    const stored = meta(PULL_REQUEST_BUILD);
    expect(stored).toMatchObject({
      branch: "feature/pay",
      head_sha: "b".repeat(40),
      pr_number: 12,
    });
  });

  test("the source branch may be written as a reference", () => {
    const triggerInfo = { ...PULL_REQUEST_BUILD.triggerInfo, "pr.sourceBranch": "refs/heads/x/y" };
    expect(meta({ ...PULL_REQUEST_BUILD, triggerInfo })["branch"]).toBe("x/y");
  });

  test.each(["True", "true"])(
    "from a fork (%s): its `main` is not ours, the commit stays",
    (is) => {
      const stored = meta(forked(is));
      expect(stored).not.toHaveProperty("branch");
      expect(stored["head_sha"]).toBe("b".repeat(40));
    },
  );

  test("a pull request in Azure Repos: they stand in the parameters, and nothing else of those is kept", () => {
    const stored = meta(AZURE_PULL_REQUEST_BUILD);
    expect(stored).toMatchObject({
      branch: "feature/pay-button",
      head_sha: "c".repeat(40),
      pr_number: 2,
    });
    expect(JSON.stringify(stored)).not.toContain("SECRET");
  });

  test("the same from a fork: no branch, the commit stays", () => {
    const triggerInfo = { ...AZURE_PULL_REQUEST_BUILD.triggerInfo, "pr.isFork": "True" };
    const stored = meta({ ...AZURE_PULL_REQUEST_BUILD, triggerInfo });
    expect(stored).not.toHaveProperty("branch");
    expect(stored["head_sha"]).toBe("c".repeat(40));
  });

  test.each(["{", "[]", '{"system.pullRequest.sourceBranch":7}', 7])(
    "parameters that say nothing usable (%p): neither",
    (parameters) => {
      const stored = meta({ ...AZURE_PULL_REQUEST_BUILD, parameters });
      expect(stored).not.toHaveProperty("branch");
    },
  );

  test("a pull request build that does not say where it comes from has neither", () => {
    const stored = meta({ ...PULL_REQUEST_BUILD, triggerInfo: undefined });
    expect(stored).not.toHaveProperty("branch");
    expect(stored).not.toHaveProperty("head_sha");
    expect(stored).not.toHaveProperty("pr_number");
  });

  test.each([
    ["refs/heads/release/1", "release/1"],
    ["refs/tags/v1", "v1"],
    ["refs/pull/12/merge", undefined],
    [undefined, undefined],
  ])("%p is %p", (sourceBranch, branch) => {
    expect(meta({ sourceBranch })["branch"]).toBe(branch as never);
  });
});

describe("a list entry", () => {
  test("is the same as long as nothing stored changes", () => {
    const first = listedBuild({ ...BUILD }, BUILD_PLACE);
    const again = listedBuild({ ...BUILD, lastChangedDate: "2026-12-31T00:00:00Z" }, BUILD_PLACE);
    const later = listedBuild({ ...BUILD, result: "failed" }, BUILD_PLACE);
    const stored = JSON.stringify(row().metadata);
    expect([first, again, later].map((b) => b !== null && isSameBuild(b, stored))).toEqual([
      true,
      true,
      false,
    ]);
    expect(first !== null && isSameBuild(first, null)).toBe(false);
  });

  test.each([
    ["deleted", { deleted: true }],
    ["without an id", { id: undefined }],
    ["with a made-up id", { id: 1.5 }],
    ["without a pipeline", { definition: undefined }],
  ])("%s is none", (_name, change) => {
    expect(listedBuild({ ...BUILD, ...change }, BUILD_PLACE)).toBeNull();
  });

  test("two projects' builds never share an id", () => {
    expect(buildExternalId("p-1", 5)).not.toBe(buildExternalId("p-2", 5));
  });
});
