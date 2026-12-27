import { pickEnum, pickIntField } from "./_lib/field-helpers.ts";
import type { MappedRow } from "./mapped-row.ts";
import {
  extractFilePath,
  parseIsoMs,
  type SonarMappingContext,
  stripTrailingSlashes,
} from "./sonarqube-issue-mapping.ts";
import { asRecord, stringField } from "./unknown-record.ts";

type HotspotStatus = "TO_REVIEW" | "REVIEWED";
const HOTSPOT_STATUSES: ReadonlySet<string> = new Set(["TO_REVIEW", "REVIEWED"]);

/** `ACKNOWLEDGED` is SonarQube Server's; SonarQube Cloud has only `FIXED` and `SAFE`. */
type HotspotResolution = "FIXED" | "SAFE" | "ACKNOWLEDGED";
const HOTSPOT_RESOLUTIONS: ReadonlySet<string> = new Set(["FIXED", "SAFE", "ACKNOWLEDGED"]);

type Probability = "HIGH" | "MEDIUM" | "LOW";
const PROBABILITIES: ReadonlySet<string> = new Set(["HIGH", "MEDIUM", "LOW"]);

const TITLE_MAX = 200;

export type SonarHotspotMappedRow = MappedRow<"sonarqube", "security_hotspot", string>;

/**
 * The hotspot's page in the SonarQube UI (the same path on SonarQube Cloud and Server); without a
 * project key the link carries the hotspot alone.
 */
export function hotspotUrl(baseUrl: string, projectKey: string | null, hotspotKey: string): string {
  const params = new URLSearchParams(
    projectKey === null ? { hotspots: hotspotKey } : { id: projectKey, hotspots: hotspotKey },
  );
  return `${stripTrailingSlashes(baseUrl)}/project/security_hotspots?${params.toString()}`;
}

function nonEmpty(s: string | undefined): string | undefined {
  return s === "" ? undefined : s;
}

export interface SonarHotspotMappingContext extends SonarMappingContext {
  /** The project the pass asked for, used when a hotspot does not name its own `project`. */
  readonly walkedProjectKey?: string;
}

/**
 * One `api/hotspots/search` item as a `security_hotspot` item. The metadata is an allow-list built
 * key by key: `assignee` and `author` (people) and every field not named here are never read.
 */
export function mapSonarHotspotToItem(
  raw: unknown,
  ctx: SonarHotspotMappingContext,
): SonarHotspotMappedRow | null {
  const row = asRecord(raw);
  if (row === undefined) {
    return null;
  }
  const key = stringField(row, "key");
  if (key === undefined || key === "") {
    return null;
  }

  const component = stringField(row, "component") ?? "";
  const projectKey =
    nonEmpty(stringField(row, "project")) ?? nonEmpty(ctx.walkedProjectKey) ?? null;
  const title = (stringField(row, "message") ?? key).slice(0, TITLE_MAX);
  const creationDate = stringField(row, "creationDate") ?? null;
  const updateDate = stringField(row, "updateDate") ?? null;
  const canonicalUrl = hotspotUrl(ctx.baseUrl, projectKey, key);

  const metadata: Record<string, unknown> = {
    key,
    project_key: projectKey,
    component,
    file_path: extractFilePath(component, projectKey ?? ""),
    line: pickIntField(row, "line"),
    rule: stringField(row, "ruleKey") ?? null,
    security_category: stringField(row, "securityCategory") ?? null,
    vulnerability_probability: pickEnum<Probability>(
      row["vulnerabilityProbability"],
      PROBABILITIES,
    ),
    status: pickEnum<HotspotStatus>(row["status"], HOTSPOT_STATUSES),
    resolution: pickEnum<HotspotResolution>(row["resolution"], HOTSPOT_RESOLUTIONS),
    creation_date: creationDate,
    update_date: updateDate,
    canonical_url: canonicalUrl,
    scm_url: projectKey === null ? null : (ctx.scmUrlByProjectKey?.get(projectKey) ?? null),
  };

  return {
    service: "sonarqube",
    type: "security_hotspot",
    externalId: key,
    title,
    bodyPreview: title,
    url: canonicalUrl,
    canonicalUrl,
    modifiedAt: parseIsoMs(updateDate) ?? parseIsoMs(creationDate) ?? ctx.syncedAt,
    metadata,
    syncedAt: ctx.syncedAt,
  };
}
