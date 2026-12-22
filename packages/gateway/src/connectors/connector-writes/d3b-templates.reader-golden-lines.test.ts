import { describe, expect, test } from "bun:test";
import { type Id, MIN, mcp, rowOf } from "./testing/d3b-templates.test-helpers.ts";
import { type BeforeStateField, beforeReaderArgKeys, pickBeforeReaderArgs } from "./types.ts";

/** The before-state fields the row's selector returns for these replies. */
function state(
  id: Id,
  input: Record<string, unknown>,
  reply: unknown,
  alsoReply?: unknown,
): readonly BeforeStateField[] {
  const reader = rowOf(id).before;
  if (reader === undefined) throw new Error(id);
  const picked = pickBeforeReaderArgs(beforeReaderArgKeys(reader), input);
  return reader.select(reply, picked, alsoReply);
}

const asText = (f: readonly BeforeStateField[]): string[] => f.map((x) => `${x.label}: ${x.value}`);

describe("D3b readers: golden before-state lines", () => {
  // documented shape: `vercel_get` returns the vendor's deployment object as is.
  const VERCEL_DEPLOYMENT = {
    id: "dpl_abcdefgh12345678",
    name: "web",
    projectId: "prj_0123456789abcdef",
    target: null,
    readyState: "READY",
    url: "web-git-feature-acme.vercel.app",
    createdAt: 1_762_000_000_000,
    meta: { githubCommitMessage: "Fix the login redirect" },
  };

  test("vercel redeploy (documented shape of vercel_get): the source, then the asked target and effect", () => {
    expect(
      asText(
        state("vercel_deployment_redeploy", MIN.vercel_deployment_redeploy, mcp(VERCEL_DEPLOYMENT)),
      ),
    ).toEqual([
      "Source deployment: dpl_abcdefgh12345678",
      "Source project: web",
      "Source target: preview",
      "Source state: READY",
      "Source URL: web-git-feature-acme.vercel.app",
      "Source created: 2025-11-01T12:26:40.000Z",
      "Source commit message: Fix the login redirect",
      "Asked: preview -> production",
      "Effect: a PRODUCTION build: it replaces the live site once ready; the deployment it replaces is not shown (the request names no project)",
    ]);
  });

  test("vercel redeploy: a preview request says it does not replace the live site", () => {
    const out = asText(
      state(
        "vercel_deployment_redeploy",
        { deploymentId: "d", target: "preview" },
        mcp(VERCEL_DEPLOYMENT),
      ),
    );
    expect(out.at(-1)).toBe("Effect: a preview build: it does not replace the live site");
  });

  test("vercel redeploy: a hostile commit message is capped and never leaves the label alone", () => {
    const out = state(
      "vercel_deployment_redeploy",
      MIN.vercel_deployment_redeploy,
      mcp({ ...VERCEL_DEPLOYMENT, meta: { githubCommitMessage: "x".repeat(1500) } }),
    );
    const commit = out.find((f) => f.label === "Source commit message")?.value ?? "";
    expect(commit.endsWith("(500 more characters not shown)")).toBe(true);
  });

  test("vercel promote: the connector's projection of the current production, beside the deployment to promote", () => {
    const project = {
      projectId: "prj_0123456789abcdef",
      name: "web",
      production: {
        id: "dpl_current0001",
        url: "web-acme.vercel.app",
        readyState: "READY",
        createdAt: 1_761_000_000_000,
      },
    };
    expect(
      asText(
        state(
          "vercel_deployment_promote",
          MIN.vercel_deployment_promote,
          mcp(project),
          mcp(VERCEL_DEPLOYMENT),
        ),
      ),
    ).toEqual([
      "Project: prj_0123456789abcdef",
      "Project name: web",
      "Current production: dpl_current0001",
      "Current production URL: web-acme.vercel.app",
      "Current production state: READY",
      "Current production since: 2025-10-20T22:40:00.000Z",
      "Will become production: deployment: dpl_abcdefgh12345678",
      "Will become production: project: web",
      "Will become production: target: preview",
      "Will become production: state: READY",
      "Will become production: URL: web-git-feature-acme.vercel.app",
      "Will become production: created: 2025-11-01T12:26:40.000Z",
      "Will become production: commit message: Fix the login redirect",
    ]);
  });

  test("vercel promote: no production yet reads (none); promoting production again, or another project's deployment, says so", () => {
    const none = { projectId: "prj_0123456789abcdef", name: "web", production: null };
    expect(
      asText(
        state(
          "vercel_deployment_promote",
          MIN.vercel_deployment_promote,
          mcp(none),
          mcp(VERCEL_DEPLOYMENT),
        ),
      ),
    ).toContain("Current production: (none)");
    const current = { ...none, production: { id: "dpl_new00000001" } };
    expect(
      asText(
        state(
          "vercel_deployment_promote",
          MIN.vercel_deployment_promote,
          mcp(current),
          mcp(VERCEL_DEPLOYMENT),
        ),
      ),
    ).toContain("Note: this deployment is production already");
    expect(
      asText(
        state(
          "vercel_deployment_promote",
          MIN.vercel_deployment_promote,
          mcp(none),
          mcp({ ...VERCEL_DEPLOYMENT, projectId: "prj_other" }),
        ),
      ),
    ).toContain("Note: this deployment belongs to a different project than the one named");
  });

  // documented shape: `netlify_get` returns the vendor's site object as is.
  const NETLIFY_SITE = {
    id: "11111111-2222-3333-4444-555555555555",
    name: "acme-web",
    url: "http://acme-web.netlify.app",
    ssl_url: "https://acme-web.netlify.app",
    build_settings: { repo_url: "https://github.com/acme/web", repo_branch: "main" },
    published_deploy: { id: "dep1", state: "ready", branch: "main", commit_ref: "abc123" },
  };
  // The connector's own projection of `netlify_deploy_list`.
  const NETLIFY_DEPLOYS = [
    {
      id: "dep1",
      state: "ready",
      branch: "main",
      context: "production",
      commit_ref: "abc123",
      created_at: "2026-11-01T10:00:00Z",
      published_at: "2026-11-01T10:02:00Z",
      error_message: null,
    },
    {
      id: "dep0",
      state: "error",
      branch: "feature-x",
      context: "branch-deploy",
      commit_ref: "def456",
      created_at: "2026-10-31T10:00:00Z",
      published_at: null,
      error_message: "build failed",
    },
  ];

  test("netlify (documented shape of netlify_get + the connector's deploy projection): site, production branch, live deploy, recent deploys", () => {
    expect(
      asText(
        state(
          "netlify_build_trigger",
          MIN.netlify_build_trigger,
          mcp(NETLIFY_SITE),
          mcp(NETLIFY_DEPLOYS),
        ),
      ),
    ).toEqual([
      "Site: acme-web",
      "URL: https://acme-web.netlify.app",
      "Production branch: main",
      "Live deploy: dep1 | ready | main | abc123",
      "Effect: a branch deploy: it is not published to the live site",
      "Recent deploys: 1. ready | production | main | abc123 | 2026-11-01T10:00:00Z; 2. error | branch-deploy | feature-x | def456 | 2026-10-31T10:00:00Z",
    ]);
  });

  test("netlify: the effect line names a production publish, and the production branch as a branch", () => {
    const prod = asText(
      state(
        "netlify_build_trigger",
        { siteId: "s", production: true },
        mcp(NETLIFY_SITE),
        mcp(NETLIFY_DEPLOYS),
      ),
    );
    expect(prod).toContain(
      "Effect: PRODUCTION: the build is published to the live site when it succeeds",
    );
    const onMain = asText(
      state(
        "netlify_build_trigger",
        { siteId: "s", branch: "main" },
        mcp(NETLIFY_SITE),
        mcp(NETLIFY_DEPLOYS),
      ),
    );
    expect(onMain).toContain(
      "Effect: this is the production branch: it would be published to the live site",
    );
  });

  test("bitrise (the connector's projection): the latest build of the branch and workflow, or none", () => {
    const build = {
      build: {
        slug: "build-slug-1",
        status: 1,
        status_text: "success",
        branch: "release/1.2",
        triggered_workflow: "deploy",
        triggered_at: "2026-11-01T09:00:00Z",
        finished_at: "2026-11-01T09:12:00Z",
      },
    };
    expect(asText(state("bitrise_build_trigger", MIN.bitrise_build_trigger, mcp(build)))).toEqual([
      "Latest build: build-slug-1",
      "Status: success",
      "Branch: release/1.2",
      "Workflow: deploy",
      "Triggered: 2026-11-01T09:00:00Z",
      "Finished: 2026-11-01T09:12:00Z",
    ]);
    expect(
      asText(state("bitrise_build_trigger", MIN.bitrise_build_trigger, mcp({ build: null }))),
    ).toEqual(["Latest build: (none: no build of this branch and workflow yet)"]);
  });

  test("bitrise: a reply with no build key is unavailable, not none", () => {
    expect(() => state("bitrise_build_trigger", MIN.bitrise_build_trigger, mcp({}))).toThrow();
  });

  test("codemagic (the connector's projection; its field names are unverified upstream): the latest build, or none with the scan count", () => {
    const build = {
      build: {
        id: "build-id-1",
        status: "finished",
        branch: "main",
        workflowId: "ios",
        index: 42,
        createdAt: "2026-11-01T09:00:00Z",
        startedAt: "2026-11-01T09:01:00Z",
        finishedAt: "2026-11-01T09:20:00Z",
      },
      scanned: 50,
    };
    expect(
      asText(state("codemagic_build_trigger", MIN.codemagic_build_trigger, mcp(build))),
    ).toEqual([
      "Latest build: build-id-1",
      "Status: finished",
      "Branch: main",
      "Workflow: ios",
      "Build number: 42",
      "Created: 2026-11-01T09:00:00Z",
      "Finished: 2026-11-01T09:20:00Z",
    ]);
    expect(
      asText(
        state(
          "codemagic_build_trigger",
          MIN.codemagic_build_trigger,
          mcp({ build: null, scanned: 50 }),
        ),
      ),
    ).toEqual(["Latest build: (none of this workflow and branch in the app's last 50 builds)"]);
  });

  // The connector's own projection of both TestFlight reads.
  const GROUPS = {
    groups: [
      { id: "g-int", name: "Internal QA", isInternalGroup: true, publicLinkEnabled: false },
      { id: "g-ext", name: "Public Beta", isInternalGroup: false, publicLinkEnabled: true },
      { id: "g-other", name: "Partners", isInternalGroup: false, publicLinkEnabled: false },
    ],
  };
  const BUILD_GROUPS = { groups: [{ id: "g-other", name: "Partners" }] };

  test("testflight: each target group's name, kind and public-link state, then the groups the build is already in", () => {
    expect(
      asText(
        state(
          "testflight_build_distribute",
          MIN.testflight_build_distribute,
          mcp(GROUPS),
          mcp(BUILD_GROUPS),
        ),
      ),
    ).toEqual([
      "Target group g-int: Internal QA (internal; public link off)",
      "Target group g-ext: Public Beta (external; PUBLIC LINK ON (anyone with the link can join))",
      "Build already in: Partners",
    ]);
  });

  test("testflight: a target that is not a group of the app says so, and twenty targets stay under the field cap", () => {
    const out = asText(
      state(
        "testflight_build_distribute",
        { appId: "1", buildId: "b", betaGroupIds: ["nope"] },
        mcp(GROUPS),
        mcp({ groups: [] }),
      ),
    );
    expect(out).toEqual(["Target group nope: NOT a group of this app", "Build already in: (none)"]);
    const ids = Array.from({ length: 20 }, (_, i) => `g${String(i)}`);
    const many = state(
      "testflight_build_distribute",
      { appId: "1", buildId: "b", betaGroupIds: ids },
      mcp({
        groups: ids.map((id) => ({
          id,
          name: id,
          isInternalGroup: false,
          publicLinkEnabled: true,
        })),
      }),
      mcp({ groups: [] }),
    );
    expect(many).toHaveLength(14);
    const folded = many.find((f) => f.label === "More target groups (8)")?.value ?? "";
    expect(folded).toContain("g19: g19 (external; PUBLIC LINK ON");
  });

  // documented shape: `firebase_get` returns the vendor's release object as is.
  test("firebase (documented shape of firebase_get): the release, then the fixed 'cannot say who already has it' line", () => {
    const release = {
      name: "projects/123/apps/1:123:android:abc/releases/rel_1",
      displayVersion: "2.4.0",
      buildVersion: "240",
      createTime: "2026-11-01T08:00:00Z",
      releaseNotes: { text: "Bug fixes" },
    };
    expect(
      asText(
        state(
          "firebase_app_distribution_distribute",
          MIN.firebase_app_distribution_distribute,
          mcp(release),
        ),
      ),
    ).toEqual([
      "Display version: 2.4.0",
      "Build version: 240",
      "Created: 2026-11-01T08:00:00Z",
      "Release notes: Bug fixes",
      "Already sent: Firebase cannot say who already has this release: every group and tester above is sent it",
    ]);
    expect(() =>
      state(
        "firebase_app_distribution_distribute",
        MIN.firebase_app_distribution_distribute,
        mcp({}),
      ),
    ).toThrow();
  });
});
