/**
 * What SonarQube does not list as open any more must not stay open in the index. A stored row that
 * says open is removed only when a COMPLETE read did not return it; resolved vulnerabilities and
 * reviewed hotspots are never removed, because the findings store reads how they ended.
 */
import { REPLACE_ITEM_SET_MAX_KEEP } from "../index/item-set-store.ts";
import type { SyncContext } from "../sync/types.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const ISSUE_TYPE = "code_issue";
const HOTSPOT_TYPE = "security_hotspot";
const OPEN_ISSUES = { key: "status", values: ["OPEN", "CONFIRMED", "REOPENED"] } as const;
const OPEN_HOTSPOTS = { key: "status", values: ["TO_REVIEW"] } as const;

function wholeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Counts the pages of one listing. It is complete only when every page had its list and the same
 * `paging.total`, every entry had a key that came once, and the entries add up to the total. A
 * missing total is never read as 0: `{}` with status 200 would otherwise empty the index.
 */
export class WalkTally {
  private readonly keys = new Set<string>();
  private entries = 0;
  private total: number | null = null;
  private broken = false;

  constructor(private readonly listField: "issues" | "hotspots" | "components") {}

  page(parsed: unknown): void {
    const root = asRecord(parsed);
    const list = root?.[this.listField];
    const total = wholeNumber(asRecord(root?.["paging"])?.["total"]);
    if (!Array.isArray(list) || total === null || (this.total !== null && this.total !== total)) {
      this.broken = true;
      return;
    }
    this.total = total;
    for (const entry of list) {
      const row = asRecord(entry);
      const key = row === undefined ? undefined : stringField(row, "key");
      if (key !== undefined && key !== "") this.keys.add(key);
      this.entries += 1;
    }
  }

  /** The keys the listing returned, or null when it was not complete. */
  completeKeys(): string[] | null {
    const complete = !this.broken && this.entries === this.total && this.keys.size === this.entries;
    return complete ? [...this.keys] : null;
  }
}

/** Removes the open issues of these projects that neither query returned. */
export function sweepIssues(
  ctx: SyncContext,
  projectKeys: readonly string[],
  keep: readonly string[],
): number {
  return ctx.replaceItemSet(ISSUE_TYPE, keep, {
    metadataIn: [{ key: "project_key", values: projectKeys }, OPEN_ISSUES],
  });
}

/** Removes the project's hotspots still to review that its walk did not return. */
export function sweepHotspots(
  ctx: SyncContext,
  projectKey: string,
  keep: readonly string[],
): number {
  return ctx.replaceItemSet(HOTSPOT_TYPE, keep, {
    metadataIn: [{ key: "project_key", values: [projectKey] }, OPEN_HOTSPOTS],
  });
}

/** Ids seen in this run whose stored project is not one of the listed projects. */
export class StrayIds {
  private readonly listed: ReadonlySet<string>;
  readonly issues: string[] = [];
  readonly hotspots: string[] = [];

  constructor(projectKeys: readonly string[]) {
    this.listed = new Set(projectKeys);
  }

  note(
    into: string[],
    row: { externalId: string; metadata: Record<string, unknown> } | null,
  ): void {
    if (row === null) return;
    // lane-census: scope=code_issue,security_hotspot service=sonarqube
    const project = row.metadata["project_key"];
    if (typeof project !== "string" || !this.listed.has(project)) into.push(row.externalId);
  }
}

/**
 * Removes the open rows of projects a complete listing does not name. An empty listing removes
 * nothing: it is what a token without access gets.
 */
export function sweepGoneProjects(
  ctx: SyncContext,
  projectKeys: readonly string[],
  strays: StrayIds,
): number {
  if (projectKeys.length === 0) return 0;
  const metadataNotIn = { key: "project_key", values: projectKeys, presentOnly: true };
  let deleted = 0;
  for (const [type, keep, open] of [
    [ISSUE_TYPE, strays.issues, OPEN_ISSUES],
    [HOTSPOT_TYPE, strays.hotspots, OPEN_HOTSPOTS],
  ] as const) {
    if (keep.length > REPLACE_ITEM_SET_MAX_KEEP) continue;
    deleted += ctx.replaceItemSet(type, keep, { metadataIn: open, metadataNotIn });
  }
  return deleted;
}
