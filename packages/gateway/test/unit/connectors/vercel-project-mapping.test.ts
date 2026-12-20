import { describe, expect, test } from "bun:test";

import { mapVercelProjectToItem } from "../../../src/connectors/vercel-project-mapping.ts";

const NOW = 1_700_009_999_999;

function makeProject(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "prj_abc123",
    name: "my-app",
    framework: "nextjs",
    owner: { username: "acme" },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_005_000_000,
    ...over,
  };
}

describe("mapVercelProjectToItem", () => {
  test("returns null for non-object input", () => {
    expect(mapVercelProjectToItem(null, { syncedAt: NOW })).toBeNull();
    expect(mapVercelProjectToItem("nope", { syncedAt: NOW })).toBeNull();
    expect(mapVercelProjectToItem(42, { syncedAt: NOW })).toBeNull();
    expect(mapVercelProjectToItem([], { syncedAt: NOW })).toBeNull();
  });

  test("returns null when project id is missing or empty", () => {
    const missingId = makeProject();
    delete missingId["id"];

    expect(mapVercelProjectToItem(missingId, { syncedAt: NOW })).toBeNull();
    expect(mapVercelProjectToItem(makeProject({ id: "" }), { syncedAt: NOW })).toBeNull();
  });

  test("maps service, type and namespaced external id", () => {
    const row = mapVercelProjectToItem(makeProject(), { syncedAt: NOW });

    expect(row?.service).toBe("vercel");
    expect(row?.type).toBe("project");
    expect(row?.externalId).toBe("project/prj_abc123");
  });

  test("maps project name, framework and dashboard URL", () => {
    const row = mapVercelProjectToItem(makeProject(), { syncedAt: NOW });

    expect(row?.title).toBe("my-app");
    expect(row?.bodyPreview).toBe("Framework: nextjs");
    expect(row?.url).toBe("https://vercel.com/acme/my-app");
    expect(row?.canonicalUrl).toBe("https://vercel.com/acme/my-app");
  });

  test("maps linked Git repository using the shared repo format", () => {
    const row = mapVercelProjectToItem(
      makeProject({ link: { type: "github", org: "acme", repo: "my-app" } }),
      { syncedAt: NOW },
    );

    expect(row?.metadata["repo"]).toBe("acme/my-app");
  });

  test("leaves repo null when linked repository details are incomplete", () => {
    const row = mapVercelProjectToItem(makeProject({ link: { type: "github", org: "acme" } }), {
      syncedAt: NOW,
    });

    expect(row?.metadata["repo"]).toBeNull();
  });

  test("uses project id as title fallback when name is missing", () => {
    const project = makeProject();
    delete project["name"];

    const row = mapVercelProjectToItem(project, { syncedAt: NOW });

    expect(row?.title).toBe("Project prj_abc123");
    expect(row?.url).toBeNull();
    expect(row?.canonicalUrl).toBeNull();
  });

  test("uses project id as title fallback when name is empty", () => {
    const row = mapVercelProjectToItem(makeProject({ name: "" }), { syncedAt: NOW });

    expect(row?.title).toBe("Project prj_abc123");
    expect(row?.url).toBeNull();
    expect(row?.canonicalUrl).toBeNull();
  });

  test("uses updatedAt, then createdAt, then syncedAt for modifiedAt", () => {
    expect(mapVercelProjectToItem(makeProject(), { syncedAt: NOW })?.modifiedAt).toBe(
      1_700_005_000_000,
    );

    expect(
      mapVercelProjectToItem(makeProject({ updatedAt: undefined }), { syncedAt: NOW })?.modifiedAt,
    ).toBe(1_700_000_000_000);

    expect(
      mapVercelProjectToItem(makeProject({ updatedAt: undefined, createdAt: undefined }), {
        syncedAt: NOW,
      })?.modifiedAt,
    ).toBe(NOW);
  });

  test("keeps timestamps as numeric values in metadata", () => {
    const row = mapVercelProjectToItem(makeProject(), { syncedAt: NOW });

    expect(row?.metadata["created_at"]).toBe(1_700_000_000_000);
    expect(row?.metadata["updated_at"]).toBe(1_700_005_000_000);
  });

  test("does not copy environment-variable data into indexed metadata", () => {
    const secret = "VERCEL_SECRET_VALUE_DO_NOT_INDEX";
    const project = makeProject({
      env: [{ key: "DATABASE_PASSWORD", value: secret }],
      environmentVariables: [{ key: "API_KEY", value: secret }],
      envVars: [{ value: secret }],
    });

    const row = mapVercelProjectToItem(project, { syncedAt: NOW });

    expect(row).not.toBeNull();
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(JSON.stringify(row?.metadata)).not.toContain("DATABASE_PASSWORD");
    expect(JSON.stringify(row?.metadata)).not.toContain("API_KEY");
  });

  test("does not expose the raw project response in metadata", () => {
    const row = mapVercelProjectToItem(
      makeProject({
        arbitrarySensitiveField: "must-not-be-copied",
        secrets: [{ value: "another-secret" }],
      }),
      { syncedAt: NOW },
    );

    expect(row).not.toBeNull();
    expect(JSON.stringify(row?.metadata)).not.toContain("must-not-be-copied");
    expect(JSON.stringify(row?.metadata)).not.toContain("another-secret");
  });

  test("syncedAt propagates", () => {
    const row = mapVercelProjectToItem(makeProject(), { syncedAt: NOW });

    expect(row?.syncedAt).toBe(NOW);
  });
});
