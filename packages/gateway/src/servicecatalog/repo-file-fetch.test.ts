import { describe, expect, test } from "bun:test";

import { RateLimitError, UnauthenticatedError } from "../sync/types.ts";
import {
  type FetchedFile,
  REPO_FILE_PATHS,
  REPO_FILE_REPOS_PER_TICK,
  runRepoFilePass,
} from "./repo-file-fetch.ts";
import type { RepoFileRow } from "./repo-file-store.ts";

type Recorded = { urn: string; rows: readonly Omit<RepoFileRow, "repoUrn">[] };

function harness(answer: (repo: string, path: string) => FetchedFile | Error, tokens = 1000) {
  const recorded: Recorded[] = [];
  const asked: string[] = [];
  let left = tokens;
  return {
    recorded,
    asked,
    deps: (due: readonly string[]) => ({
      provider: "github" as const,
      due,
      nowMs: 42,
      tryAcquire: async () => left-- > 0,
      record: (urn: string, rows: readonly Omit<RepoFileRow, "repoUrn">[]) =>
        recorded.push({ urn, rows }),
      fetch: async (repo: string, path: string) => {
        asked.push(`${repo}:${path}`);
        const a = answer(repo, path);
        if (a instanceof Error) throw a;
        return a;
      },
    }),
  };
}

describe("runRepoFilePass", () => {
  test("records every allowlisted path of each due repo with its status", async () => {
    const h = harness((_r, path) =>
      path === "CODEOWNERS"
        ? { kind: "found", content: "* @a", sizeBytes: 4 }
        : path === "catalog-info.yaml"
          ? { kind: "over_cap", sizeBytes: 90_000 }
          : path === "docs/CODEOWNERS"
            ? { kind: "error", detail: "not a file" }
            : { kind: "missing" },
    );
    const out = await runRepoFilePass(h.deps(["acme/pay"]));
    expect(out).toEqual({ fetchedRepos: 1, skippedForBudget: 0 });
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]?.urn).toBe("github:acme/pay");
    const byPath = Object.fromEntries((h.recorded[0]?.rows ?? []).map((r) => [r.path, r]));
    expect(Object.keys(byPath).sort()).toEqual([...REPO_FILE_PATHS.github].sort());
    expect(byPath["CODEOWNERS"]).toEqual({
      path: "CODEOWNERS",
      status: "found",
      content: "* @a",
      sizeBytes: 4,
      detail: null,
      fetchedAt: 42,
    });
    expect(byPath["catalog-info.yaml"]?.status).toBe("over_cap");
    expect(byPath["catalog-info.yaml"]?.content).toBeNull();
    expect(byPath["docs/CODEOWNERS"]?.detail).toBe("not a file");
  });

  test("at most three repos per tick, in the order given", async () => {
    const h = harness(() => ({ kind: "missing" }));
    const out = await runRepoFilePass(h.deps(["a/1", "a/2", "a/3", "a/4", "a/5"]));
    expect(out.fetchedRepos).toBe(REPO_FILE_REPOS_PER_TICK);
    expect(h.recorded.map((r) => r.urn)).toEqual(["github:a/1", "github:a/2", "github:a/3"]);
  });

  test("no tokens: nothing recorded, the budget skip is counted", async () => {
    const h = harness(() => ({ kind: "missing" }), 0);
    const out = await runRepoFilePass(h.deps(["a/1", "a/2"]));
    expect(h.recorded).toEqual([]);
    expect(out.skippedForBudget).toBe(2);
  });

  test("running out mid-repo records no partial repo", async () => {
    const h = harness(() => ({ kind: "missing" }), REPO_FILE_PATHS.github.length + 2);
    const out = await runRepoFilePass(h.deps(["a/1", "a/2"]));
    expect(h.recorded.map((r) => r.urn)).toEqual(["github:a/1"]);
    expect(out).toEqual({ fetchedRepos: 1, skippedForBudget: 1 });
  });

  test("a rate limit mid-repo stops the pass and is rethrown; earlier repos stay", async () => {
    const h = harness((repo) =>
      repo === "a/2" ? new RateLimitError(new Date(0)) : { kind: "missing" },
    );
    await expect(runRepoFilePass(h.deps(["a/1", "a/2", "a/3"]))).rejects.toBeInstanceOf(
      RateLimitError,
    );
    expect(h.recorded.map((r) => r.urn)).toEqual(["github:a/1"]);
  });

  test("an unauthenticated error is rethrown", async () => {
    const h = harness(() => new UnauthenticatedError("bad token"));
    await expect(runRepoFilePass(h.deps(["a/1"]))).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  test("gitlab reads its own allowlist", async () => {
    const h = harness(() => ({ kind: "missing" }));
    await runRepoFilePass({ ...h.deps(["g/p"]), provider: "gitlab" });
    expect(h.recorded[0]?.urn).toBe("gitlab:g/p");
    expect(h.recorded[0]?.rows.map((r) => r.path)).toContain(".gitlab/CODEOWNERS");
  });

  test("every path 404 and the repo itself 404: error rows, never 'no CODEOWNERS'", async () => {
    const h = harness(() => ({ kind: "missing" }));
    await runRepoFilePass({ ...h.deps(["acme/gone"]), probeRepo: async () => "not_found" });
    const rows = h.recorded[0]?.rows ?? [];
    expect(
      rows.every(
        (r) => r.status === "error" && r.detail === "repository not found or not accessible",
      ),
    ).toBe(true);
  });

  test("every path 404 but the repo exists: missing rows stand", async () => {
    const h = harness(() => ({ kind: "missing" }));
    await runRepoFilePass({ ...h.deps(["acme/pay"]), probeRepo: async () => "ok" });
    expect((h.recorded[0]?.rows ?? []).every((r) => r.status === "missing")).toBe(true);
  });

  test("an invalid repository id is never requested", async () => {
    const h = harness(() => ({ kind: "missing" }));
    await runRepoFilePass(h.deps(["a/b/../../user", "a/b?x", "acme/pay"]));
    expect(h.asked.some((a) => a.startsWith("a/b"))).toBe(false);
    const bad = h.recorded.filter((r) => r.urn.startsWith("github:a/b"));
    expect(bad).toHaveLength(2);
    expect(bad.every((r) => r.rows.every((x) => x.detail === "invalid repository id"))).toBe(true);
  });
});

describe("an unknown probe answer (review fix)", () => {
  test("every path 404 and the probe cannot tell: error rows (never missing), so the queue moves on", async () => {
    const h = harness(() => ({ kind: "missing" }));
    const r = await runRepoFilePass({
      ...h.deps(["acme/pay", "acme/web"]),
      probeRepo: async (id) => (id === "acme/pay" ? "unknown" : "ok"),
    });
    expect(h.recorded.map((x) => x.urn)).toEqual(["github:acme/pay", "github:acme/web"]);
    const pay = h.recorded[0]?.rows ?? [];
    expect(
      pay.every((x) => x.status === "error" && x.detail === "repository could not be checked"),
    ).toBe(true);
    expect(r.fetchedRepos).toBe(2);
  });
});
