/**
 * Phase 8 S1b: a GitHub sync tick fetches the allowlisted files of every repo a declared service binds
 * (and only those), on the same instance base, and records them in `repo_file`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_DEPLOY_ENVIRONMENTS,
  DEFAULT_EXCLUDE_PR_LABELS,
  DEFAULT_INCIDENT_WINDOW_MINUTES,
  NO_INCIDENT_BINDINGS,
} from "../metrics/dora-config.ts";
import { projectDeclaredServices } from "../servicecatalog/declared-projection.ts";
import { readRepoFiles } from "../servicecatalog/repo-file-store.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createGithubSyncable } from "./github-sync.ts";

const ENSURE_MCP = { ensureGithubMcpRunning: async (): Promise<void> => {} };
const realFetch = globalThis.fetch;
let seen: string[] = [];

beforeEach(() => {
  seen = [];
  globalThis.fetch = ((input: unknown) => {
    const url =
      typeof input === "string" ? input : String((input as { url?: string }).url ?? input);
    seen.push(url);
    if (url.endsWith("/user"))
      return Promise.resolve(new Response(JSON.stringify({ login: "me" }), { status: 200 }));
    if (url.includes("/events")) return Promise.resolve(new Response("[]", { status: 200 }));
    if (url.endsWith("/repos/acme/pay/contents/.github/CODEOWNERS")) {
      const content = Buffer.from("* @acme/payments").toString("base64");
      return Promise.resolve(
        new Response(JSON.stringify({ type: "file", size: 16, encoding: "base64", content }), {
          status: 200,
        }),
      );
    }
    return Promise.resolve(new Response("{}", { status: 404 }));
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("github sync: the repo-file pass", () => {
  test("fetches the bound repo's allowlisted files and records them; an unbound repo is never asked", async () => {
    const db = createMemoryIndexDb();
    projectDeclaredServices(
      db,
      [
        {
          serviceId: "payments",
          repos: [
            { provider: "github", providerId: "acme/pay" },
            { provider: "gitlab", providerId: "g/other" },
          ],
          pagerdutyServices: [],
          deployWorkflowPattern: /^[Dd]eploy/,
          incidentWindowMinutes: DEFAULT_INCIDENT_WINDOW_MINUTES,
          excludePrLabels: DEFAULT_EXCLUDE_PR_LABELS,
          deployEnvironments: DEFAULT_DEPLOY_ENVIRONMENTS,
          severityP1Aliases: [],
          ...NO_INCIDENT_BINDINGS,
        },
      ],
      1,
    );
    const ctx = syncTestContext(db, createStubVault({ "github.pat": "pat-test" }), "github");
    await createGithubSyncable(ENSURE_MCP).sync(ctx, null);
    const rows = readRepoFiles(db, "github:acme/pay");
    expect(rows.find((r) => r.path === ".github/CODEOWNERS")?.content).toBe("* @acme/payments");
    expect(rows.find((r) => r.path === "CODEOWNERS")?.status).toBe("missing");
    expect(seen.some((u) => u.includes("/contents/") && !u.includes("/repos/acme/pay/"))).toBe(
      false,
    );
    expect(readRepoFiles(db, "gitlab:g/other")).toEqual([]);
    db.close();
  });
});
