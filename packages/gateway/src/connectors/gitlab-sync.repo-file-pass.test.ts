import { expect, test } from "bun:test";

import { RateLimitError, type SyncContext } from "../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createGitlabSyncable } from "./gitlab-sync.ts";

/** A context with one repository due for the repo-file pass, whose file reads answer `fileReply`. */
function setup(fileReply: () => Response, record?: () => void) {
  const base = syncTestContext(
    createMemoryIndexDb(),
    createStubVault({ "gitlab.pat": "tok" }),
    "gitlab",
  );
  const recorded: string[] = [];
  const penalised: number[] = [];
  const warnings: string[] = [];
  const ctx = {
    ...base,
    repoFileDue: () => ["g/pay"],
    recordOwnRepoFiles: (urn: string) => {
      record?.();
      recorded.push(urn);
    },
    rateLimiter: {
      acquire: async () => {},
      tryAcquire: async () => true,
      penalise: (_provider: string, ms: number) => penalised.push(ms),
    },
    logger: {
      debug: () => {},
      info: () => {},
      error: () => {},
      warn: (_o: unknown, msg?: string) => warnings.push(String(msg)),
    },
  } as unknown as SyncContext;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) =>
    urlFromFetchInput(input).includes("/repository/files/")
      ? fileReply()
      : Response.json([])) as typeof fetch;
  const sync = () =>
    createGitlabSyncable({ ensureGitlabMcpRunning: async () => {} }).sync(ctx, null);
  return { sync, recorded, penalised, warnings };
}

describeWithFetchRestore("gitlab repo-file pass inside the sync", () => {
  test("a 429 on a file read ends the sync and holds back the next GitLab requests", async () => {
    const s = setup(() => new Response("", { status: 429, headers: { "retry-after": "120" } }));
    await expect(s.sync()).rejects.toBeInstanceOf(RateLimitError);
    expect(s.penalised).toHaveLength(1);
    expect(s.penalised[0]).toBeGreaterThan(60_000);
    expect(s.recorded).toEqual([]);
  });

  test("any other failure of the pass is logged and the sync still completes", async () => {
    const s = setup(
      () => new Response("", { status: 503 }),
      () => {
        throw new Error("database is locked");
      },
    );
    const result = await s.sync();
    expect(result.cursor).not.toBeNull();
    expect(s.warnings).toContain("repo-file pass failed (non-fatal)");
    expect(s.penalised).toEqual([]);
  });
});
