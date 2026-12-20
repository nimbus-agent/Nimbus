import type { MappedRow } from "./mapped-row.ts";
import { asRecord, numberField, stringField } from "./unknown-record.ts";

export interface VercelProjectMappingContext {
  readonly syncedAt: number;
}

export type VercelProjectMappedRow = MappedRow<"vercel", "project">;

function projectUrl(ownerSlug: string | null, projectName: string): string | null {
  if (ownerSlug === null || ownerSlug === "") {
    return null;
  }
  return `https://vercel.com/${ownerSlug}/${projectName}`;
}

export function mapVercelProjectToItem(
  raw: unknown,
  ctx: VercelProjectMappingContext,
): VercelProjectMappedRow | null {
  const row = asRecord(raw);
  if (row === undefined) {
    return null;
  }

  const id = stringField(row, "id");
  if (id === undefined || id === "") {
    return null;
  }

  const name = stringField(row, "name") ?? null;
  const framework = stringField(row, "framework") ?? null;

  const owner = asRecord(row["owner"]);
  const ownerSlug = owner === undefined ? null : (stringField(owner, "username") ?? null);

  const link = asRecord(row["link"]);
  const repoOrg = link === undefined ? null : (stringField(link, "org") ?? null);
  const repoName = link === undefined ? null : (stringField(link, "repo") ?? null);
  const repo =
    repoOrg !== null && repoOrg !== "" && repoName !== null && repoName !== ""
      ? `${repoOrg}/${repoName}`
      : null;

  const createdAt = numberField(row, "createdAt") ?? null;
  const updatedAt = numberField(row, "updatedAt") ?? null;
  const modifiedAt = updatedAt ?? createdAt ?? ctx.syncedAt;

  const canonicalUrl = name === null || name === "" ? null : projectUrl(ownerSlug, name);

  // Explicit allowlist: never spread or serialize the raw API response.
  // Environment-variable values and other unapproved fields must not be indexed.
  const metadata: Record<string, unknown> = {
    project_id: id,
    name,
    framework,
    repo,
    created_at: createdAt,
    updated_at: updatedAt,
    canonical_url: canonicalUrl,
  };

  return {
    service: "vercel",
    type: "project",
    externalId: `project/${id}`,
    title: name === null || name === "" ? `Project ${id}` : name,
    bodyPreview: framework === null ? "" : `Framework: ${framework}`,
    url: canonicalUrl,
    canonicalUrl,
    modifiedAt,
    metadata,
    syncedAt: ctx.syncedAt,
  };
}
