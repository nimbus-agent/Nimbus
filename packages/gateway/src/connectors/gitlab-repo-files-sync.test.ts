/** Phase 8 S1b: a GitLab sync tick records the allowlisted files of the GitLab repos declared services bind. */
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
import { createGitlabSyncable } from "./gitlab-sync.ts";

const realFetch = globalThis.fetch;
let seen: string[] = [];
beforeEach(() => {
  seen = [];
  globalThis.fetch = ((input: unknown) => {
    const url =
      typeof input === "string" ? input : String((input as { url?: string }).url ?? input);
    seen.push(url);
    if (url.includes("/projects/g%2Fpay/repository/files/CODEOWNERS?ref=HEAD")) {
      const content = Buffer.from("* @g/team").toString("base64");
      return Promise.resolve(
        new Response(JSON.stringify({ size: 9, encoding: "base64", content }), { status: 200 }),
      );
    }
    if (url.includes("/repository/files/"))
      return Promise.resolve(new Response("{}", { status: 404 }));
    return Promise.resolve(new Response("[]", { status: 200 }));
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("gitlab sync: the repo-file pass", () => {
  test("records the bound GitLab repo's files and asks for no other repo", async () => {
    const db = createMemoryIndexDb();
    projectDeclaredServices(
      db,
      [
        {
          serviceId: "payments",
          repos: [
            { provider: "gitlab", providerId: "g/pay" },
            { provider: "github", providerId: "acme/other" },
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
    const ctx = syncTestContext(db, createStubVault({ "gitlab.pat": "glpat" }), "gitlab");
    await createGitlabSyncable({ ensureGitlabMcpRunning: async () => {} }).sync(ctx, null);
    const rows = readRepoFiles(db, "gitlab:g/pay");
    expect(rows.find((r) => r.path === "CODEOWNERS")?.content).toBe("* @g/team");
    expect(rows.find((r) => r.path === ".gitlab/CODEOWNERS")?.status).toBe("missing");
    expect(
      seen
        .filter((u) => u.includes("/repository/files/"))
        .every((u) => u.includes("/projects/g%2Fpay/")),
    ).toBe(true);
    db.close();
  });
});
