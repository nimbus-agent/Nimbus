import { describe, expect, test } from "bun:test";

import { RateLimitError, type SyncContext, UnauthenticatedError } from "../sync/types.ts";
import { GITHUB_DOTCOM_BASE } from "./github-api-base.ts";
import { runGithubSidePasses } from "./github-side-passes.ts";

type Warn = { readonly msg: string };

/** A context whose PR-file pass has no candidates unless `prThrows`, and whose repo-file pass throws `repoThrows`. */
function ctxWith(opts: {
  readonly prThrows?: unknown;
  readonly repoThrows?: unknown;
  readonly warns: Warn[];
  readonly pruned?: { n: number };
}): SyncContext {
  const ctx = {
    logger: {
      warn: (_o: unknown, msg: string) => opts.warns.push({ msg }),
      info: () => undefined,
      debug: () => undefined,
      error: () => undefined,
    },
    rateLimiter: { tryAcquire: () => true, acquire: async () => undefined },
    prFileCandidates: () => {
      if (opts.prThrows !== undefined) throw opts.prThrows;
      return [];
    },
    recordPrChangedFiles: () => undefined,
    repoFileDue: () => {
      if (opts.repoThrows !== undefined) throw opts.repoThrows;
      return [];
    },
    recordOwnRepoFiles: () => undefined,
    pruneUnboundRepoFiles: () => {
      if (opts.pruned !== undefined) opts.pruned.n++;
      return 0;
    },
  };
  return ctx as unknown as SyncContext;
}

const run = (ctx: SyncContext) => runGithubSidePasses(ctx, "pat", 1_000, GITHUB_DOTCOM_BASE);

describe("runGithubSidePasses", () => {
  test("with nothing due, both passes run and unbound repo files are pruned", async () => {
    const warns: Warn[] = [];
    const pruned = { n: 0 };
    await run(ctxWith({ warns, pruned }));
    expect(warns).toEqual([]);
    expect(pruned.n).toBe(1);
  });

  test("an unexpected repo-file error only warns", async () => {
    const warns: Warn[] = [];
    await run(ctxWith({ repoThrows: new Error("boom"), warns }));
    expect(warns.map((w) => w.msg)).toEqual(["repo-file pass failed (non-fatal)"]);
  });

  test("a repo-file rate limit or 401 propagates", async () => {
    const warns: Warn[] = [];
    await expect(
      run(ctxWith({ repoThrows: new RateLimitError(new Date(0)), warns })),
    ).rejects.toBeInstanceOf(RateLimitError);
    await expect(
      run(ctxWith({ repoThrows: new UnauthenticatedError(), warns })),
    ).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(warns).toEqual([]);
  });

  test("an unexpected PR-file error only warns, and the repo-file pass still runs", async () => {
    const warns: Warn[] = [];
    const pruned = { n: 0 };
    await run(ctxWith({ prThrows: new Error("boom"), warns, pruned }));
    expect(warns.map((w) => w.msg)).toEqual(["PR changed-file pass failed (non-fatal)"]);
    expect(pruned.n).toBe(1);
  });

  test("a PR-file rate limit or 401 propagates", async () => {
    const warns: Warn[] = [];
    await expect(
      run(ctxWith({ prThrows: new RateLimitError(new Date(0)), warns })),
    ).rejects.toBeInstanceOf(RateLimitError);
    await expect(
      run(ctxWith({ prThrows: new UnauthenticatedError(), warns })),
    ).rejects.toBeInstanceOf(UnauthenticatedError);
  });
});
