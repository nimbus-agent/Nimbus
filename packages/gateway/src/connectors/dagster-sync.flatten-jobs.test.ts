import { expect, test } from "bun:test";
import { flattenJobs } from "./dagster-sync.ts";
import { FULL_PIPELINE, FULL_REPO_NODE } from "./testing/dagster-sync.test-helpers.ts";

// ──────────────────────────────────────────────────────────────────────────────
// Unit tests for flattenJobs (exported pure function)
// ──────────────────────────────────────────────────────────────────────────────

test("flattenJobs: returns empty array for non-record input (null)", () => {
  // asRecord(null) → undefined → ?? {} → repos = {}
  const result = flattenJobs(null);
  expect(result).toEqual([]);
});

test("flattenJobs: returns empty array for non-record input (primitive)", () => {
  // asRecord(42) → undefined → ?? {}
  const result = flattenJobs(42);
  expect(result).toEqual([]);
});

test("flattenJobs: returns empty array when repositoriesOrError is missing", () => {
  // asRecord({}) = {} → repos = {} → nodes is undefined → !Array.isArray → []
  const result = flattenJobs({});
  expect(result).toEqual([]);
});

test("flattenJobs: returns empty array when repositoriesOrError is not a record", () => {
  // asRecord("string") → undefined → ?? {}
  const result = flattenJobs({ repositoriesOrError: "not-a-record" });
  expect(result).toEqual([]);
});

test("flattenJobs: returns empty array on PythonError typename", () => {
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "PythonError",
      message: "boom",
    },
  });
  expect(result).toEqual([]);
});

test("flattenJobs: returns empty array when nodes is not an array", () => {
  // nodes is a string → !Array.isArray → return []
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: "not-an-array",
    },
  });
  expect(result).toEqual([]);
});

test("flattenJobs: returns empty array when nodes is an object (not array)", () => {
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: { 0: FULL_REPO_NODE },
    },
  });
  expect(result).toEqual([]);
});

test("flattenJobs: skips non-record node entries (null in nodes array)", () => {
  // flattenRepoPipelines: asRecord(null) → undefined → return false (skipped)
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: [null, FULL_REPO_NODE],
    },
  });
  // null node is skipped; FULL_REPO_NODE contributes 1 job
  expect(result).toHaveLength(1);
  expect(result[0]!.name).toBe("my_job");
});

test("flattenJobs: skips non-record node entries (string in nodes array)", () => {
  // flattenRepoPipelines: asRecord("string") → undefined → return false
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: ["not-an-object"],
    },
  });
  expect(result).toEqual([]);
});

test("flattenJobs: skips node where pipelines is not an array", () => {
  // flattenRepoPipelines: !Array.isArray(pipelines) → return false
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: [
        {
          name: "repo_x",
          location: { name: "loc" },
          pipelines: "not-an-array",
        },
      ],
    },
  });
  expect(result).toEqual([]);
});

test("flattenJobs: skips node where pipelines is null (not an array)", () => {
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: [
        {
          name: "repo_x",
          location: { name: "loc" },
          pipelines: null,
        },
      ],
    },
  });
  expect(result).toEqual([]);
});

test("flattenJobs: skips non-record pipeline entries (primitive in pipelines)", () => {
  // flattenRepoPipelines inner loop: asRecord(p) → undefined → continue (line 116)
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: [
        {
          name: "repo_x",
          location: { name: "loc" },
          pipelines: [42, "a-string", FULL_PIPELINE],
        },
      ],
    },
  });
  // 42 and "a-string" skipped; FULL_PIPELINE valid
  expect(result).toHaveLength(1);
  expect(result[0]!.name).toBe("my_job");
});

test("flattenJobs: skips pipeline with empty name", () => {
  // name === "" → continue
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: [
        {
          name: "repo_x",
          location: { name: "loc" },
          pipelines: [{ id: "bad", name: "" }, FULL_PIPELINE],
        },
      ],
    },
  });
  expect(result).toHaveLength(1);
  expect(result[0]!.name).toBe("my_job");
});

test("flattenJobs: skips pipeline with no name field (stringField returns undefined)", () => {
  // stringField returns undefined for missing key → name === undefined → continue
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: [
        {
          name: "repo_x",
          location: { name: "loc" },
          pipelines: [{ id: "no-name-field" }, FULL_PIPELINE],
        },
      ],
    },
  });
  expect(result).toHaveLength(1);
});

test("flattenJobs: location is null when location field is absent", () => {
  // locationRow === undefined → null (line 109 false branch)
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: [
        {
          name: "repo_x",
          // no location field
          pipelines: [FULL_PIPELINE],
        },
      ],
    },
  });
  expect(result).toHaveLength(1);
  expect(result[0]!.location).toBeNull();
});

test("flattenJobs: location is null when location field is a primitive", () => {
  // asRecord("string") → undefined → null
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: [
        {
          name: "repo_x",
          location: "not-an-object",
          pipelines: [FULL_PIPELINE],
        },
      ],
    },
  });
  expect(result).toHaveLength(1);
  expect(result[0]!.location).toBeNull();
});

test("flattenJobs: location is populated when location object has name field", () => {
  // locationRow defined → stringField → location string (line 109 true branch)
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: [
        {
          name: "repo_x",
          location: { name: "prod_location" },
          pipelines: [FULL_PIPELINE],
        },
      ],
    },
  });
  expect(result).toHaveLength(1);
  expect(result[0]!.location).toBe("prod_location");
  expect(result[0]!.repository).toBe("repo_x");
});

test("flattenJobs: returns correct raw record on each flat job", () => {
  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: [FULL_REPO_NODE],
    },
  });
  expect(result).toHaveLength(1);
  const job = result[0]!;
  expect(job.name).toBe("my_job");
  expect(job.repository).toBe("my_repo");
  expect(job.location).toBe("my_location");
  expect(job.raw).toBeDefined();
});

test("flattenJobs: caps at MAX_JOBS (2000) and breaks early", () => {
  // Generate 2001 pipelines; flattenRepoPipelines should return true after 2000
  // causing the outer loop to break and stopping at exactly 2000
  const pipelines: unknown[] = [];
  for (let i = 0; i < 2001; i++) {
    pipelines.push({ id: `p${i}`, name: `job_${i}`, isJob: true, tags: [] });
  }

  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: [
        {
          name: "big_repo",
          location: { name: "loc" },
          pipelines,
        },
      ],
    },
  });
  // Capped at MAX_JOBS=2000
  expect(result).toHaveLength(2000);
});

test("flattenJobs: MAX_JOBS cap breaks outer nodes loop (multiple repos exceeding cap)", () => {
  // First repo has exactly 2000 pipelines → flattenRepoPipelines returns true → outer break
  const pipelines: unknown[] = [];
  for (let i = 0; i < 2000; i++) {
    pipelines.push({ id: `p${i}`, name: `job_${i}`, isJob: true, tags: [] });
  }

  const result = flattenJobs({
    repositoriesOrError: {
      __typename: "RepositoryConnection",
      nodes: [
        {
          name: "repo_a",
          location: { name: "loc_a" },
          pipelines,
        },
        {
          // This second repo should NOT be visited due to the break
          name: "repo_b",
          location: { name: "loc_b" },
          pipelines: [FULL_PIPELINE],
        },
      ],
    },
  });
  // Exactly 2000: second repo's job not included
  expect(result).toHaveLength(2000);
});
