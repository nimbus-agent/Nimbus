import { describe, expect, test } from "bun:test";

import { DEFAULT_NIMBUS_OWNERSHIP_TOML } from "../config/nimbus-toml.ts";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { LocalIndex } from "../index/local-index.ts";
import {
  DEFAULT_DEPLOY_ENVIRONMENTS,
  DEFAULT_EXCLUDE_PR_LABELS,
  DEFAULT_INCIDENT_WINDOW_MINUTES,
  NO_INCIDENT_BINDINGS,
} from "../metrics/dora-config.ts";
import { runOwnershipPass } from "../ownership/ownership-pass.ts";
import { projectDeclaredServices } from "../servicecatalog/declared-projection.ts";
import { recordRepoFiles } from "../servicecatalog/repo-file-store.ts";
import { createWhoOwnsTool, WHO_OWNS_MAX_PATH_CHARS } from "./who-owns-tool.ts";

const NOW = 1_800_000_000_000;
const ROOT = "/repo/alpha";
const URN = "github:acme/api";

function fakeSpawn(): typeof Bun.spawn {
  return ((cmd: string[]) => ({
    exited: Promise.resolve(0),
    stdout: new Response(cmd.includes("get-url") ? "git@github.com:acme/api.git" : "origin\n").body,
  })) as unknown as typeof Bun.spawn;
}

async function seeded(): Promise<LocalIndex> {
  const db = createMemoryIndexDb();
  for (const [line, email, name] of [
    [1, "ann@x.com", "Ann"],
    [2, "ann@x.com", "Ann"],
    [3, "bob@x.com", "Bob"],
  ] as const) {
    db.run(
      `INSERT INTO git_blame_line
         (repo_root, file_path, line_no, commit_sha, author_name, author_email, author_time_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [ROOT, "src/a.ts", line, `sha${String(line)}`, name, email, NOW - 86_400_000],
    );
  }
  projectDeclaredServices(
    db,
    [
      {
        serviceId: "checkout",
        repos: [{ provider: "github", providerId: "acme/api" }],
        pagerdutyServices: [],
        deployWorkflowPattern: /^[Dd]eploy/,
        incidentWindowMinutes: DEFAULT_INCIDENT_WINDOW_MINUTES,
        excludePrLabels: DEFAULT_EXCLUDE_PR_LABELS,
        deployEnvironments: DEFAULT_DEPLOY_ENVIRONMENTS,
        severityP1Aliases: [],
        ...NO_INCIDENT_BINDINGS,
      },
    ],
    NOW,
  );
  await runOwnershipPass(db, {
    nowMs: NOW,
    roots: [ROOT],
    config: { ...DEFAULT_NIMBUS_OWNERSHIP_TOML, ignoreGlobs: [] },
    serviceRepoUrns: new Map([["checkout", [URN]]]),
    spawn: fakeSpawn(),
  });
  const content = "* @team\n/src/ @acme/payments docs@example.com\n";
  recordRepoFiles(db, URN, [
    {
      path: ".github/CODEOWNERS",
      status: "found",
      content,
      sizeBytes: content.length,
      detail: null,
      fetchedAt: NOW,
    },
  ]);
  return new LocalIndex(db);
}

function run(tool: ReturnType<typeof createWhoOwnsTool>, input: unknown) {
  const exec = tool.execute as unknown as (i: unknown) => Promise<Record<string, unknown>>;
  return exec(input);
}

const alwaysExists = (): boolean => true;

describe("who_owns", () => {
  test("answers with CODEOWNERS, the service and its team, and the authorship ranking", async () => {
    const localIndex = await seeded();
    const tool = createWhoOwnsTool({ localIndex, roots: () => [ROOT], exists: alwaysExists });
    const r = await run(tool, { path: "src/a.ts" });
    expect(r["path"]).toBe("src/a.ts");
    expect(r["codeowners"]).toEqual({
      status: "found",
      owners: ["@acme/payments", "docs"],
      file: ".github/CODEOWNERS",
      line: 2,
      lines: [2],
    });
    expect(r["service"]).toEqual({
      id: "checkout",
      owners: [{ value: "@team", source: "CODEOWNERS" }],
    });
    const authorship = r["authorship"] as { label: string; share: number }[];
    expect(authorship.map((a) => a.label)).toEqual(["Ann", "Bob"]);
    expect(JSON.stringify(r)).not.toContain("@x.com");
    expect(JSON.stringify(r)).not.toContain("example.com");
  });

  test("a path outside every indexed root is refused", async () => {
    const localIndex = await seeded();
    const tool = createWhoOwnsTool({ localIndex, roots: () => [ROOT], exists: alwaysExists });
    expect(await run(tool, { path: "/etc/passwd" })).toEqual({
      refused: "path is outside every indexed root",
    });
    expect(await run(tool, { path: "../../etc/passwd" })).toEqual({
      refused: "path is outside every indexed root",
    });
  });

  test("an over-long, empty or missing path is refused before any lookup", async () => {
    const localIndex = await seeded();
    const tool = createWhoOwnsTool({ localIndex, roots: () => [ROOT], exists: alwaysExists });
    const refusal = { refused: `path must be 1..${String(WHO_OWNS_MAX_PATH_CHARS)} characters` };
    expect(await run(tool, { path: "a".repeat(2000) })).toEqual(refusal);
    expect(await run(tool, { path: "  " })).toEqual(refusal);
    expect(await run(tool, {})).toEqual(refusal);
  });

  test("no indexed roots refuses", async () => {
    const localIndex = await seeded();
    const tool = createWhoOwnsTool({ localIndex, roots: () => [], exists: alwaysExists });
    expect(await run(tool, { path: "src/a.ts" })).toEqual({ refused: "no indexed roots" });
  });
});

test("who_owns on a directory uses the directory's authorship and matches it as a directory", async () => {
  const localIndex = await seeded();
  const tool = createWhoOwnsTool({ localIndex, roots: () => [ROOT], exists: alwaysExists });
  const r = await run(tool, { path: "src" });
  expect((r["authorship"] as unknown[]).length).toBeGreaterThan(0);
  expect(r["codeowners"]).toMatchObject({ status: "found", owners: ["@acme/payments", "docs"] });
});
