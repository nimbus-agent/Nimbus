// Phase 8 S1d-2: "who owns this file?" from local data only. A file in an ownership root resolves to
// the repository the root tracks (the ownership pass's `workspace --tracks_remote--> repo` edge, whose
// external id is the `<provider>:<id>` URN `repo_file` uses), then to that repository's effective
// CODEOWNERS (read in its forge's dialect) and to the service the root rolls up to, with the service's
// owners from the S1d-1 service view. Reads only: no write, no egress, no model.
//
// Every CODEOWNERS outcome is its own status, so a file is never shown as unowned because CODEOWNERS
// was not fetched, could not be read, or lives on a forge whose files are not fetched.

import type { Database } from "bun:sqlite";

import { repoUrnForRoot, servicesForRoot } from "../ownership/ownership-store.ts";
import { effectiveCodeowners, ownersForPathWithLines, parseCodeowners } from "./codeowners.ts";
import { type RepoFileRow, readRepoFiles } from "./repo-file-store.ts";
import { buildServiceViews, type Sourced } from "./service-view.ts";

export type CodeownersAnswer =
  | {
      readonly status: "found";
      readonly owners: readonly string[];
      readonly file: string;
      /** The deciding rule's line (the last contributing section's, or the unowning rule's). */
      readonly line: number;
      /** Every contributing section's rule line, in section order (one entry for GitHub). */
      readonly lines: readonly number[];
    }
  | { readonly status: "no_match"; readonly file: string }
  | { readonly status: "fetch_failed"; readonly detail: string }
  | {
      readonly status: "no_file" | "not_fetched" | "not_bound" | "unsupported_provider" | "no_repo";
    };

/** One service, or several when the root's repository is bound to more than one (never the first). */
export type ServiceAnswer =
  | { readonly id: string; readonly owners: readonly Sourced<string>[] }
  | { readonly ambiguous: readonly string[] };

export type FileOwnerAnswer = {
  readonly repoUrn: string | null;
  readonly relPath: string;
  readonly codeowners: CodeownersAnswer;
  readonly service: ServiceAnswer | null;
};

/** Whether a declared service lists this repo URN (the only repos whose files the syncs fetch). */
function declaredBinds(db: Database, repoUrn: string): boolean {
  const rows = db
    .query("SELECT metadata FROM item WHERE service = 'nimbus' AND type = 'service'")
    .all() as { metadata: string | null }[];
  return rows.some((r) => {
    try {
      const repos = (JSON.parse(r.metadata ?? "{}") as Record<string, unknown>)["repos"];
      return Array.isArray(repos) && repos.includes(repoUrn);
    } catch {
      return false;
    }
  });
}

const CODEOWNERS_NAME = /(^|\/)CODEOWNERS$/;

function unreadableDetail(r: RepoFileRow): string {
  return r.status === "over_cap" ? "over the size cap" : (r.detail ?? "fetch failed");
}

function codeownersFor(db: Database, repoUrn: string, relPath: string): CodeownersAnswer {
  const provider = repoUrn.slice(0, repoUrn.indexOf(":"));
  if (provider !== "github" && provider !== "gitlab") return { status: "unsupported_provider" };
  const rows = readRepoFiles(db, repoUrn);
  if (rows.length === 0) {
    return { status: declaredBinds(db, repoUrn) ? "not_fetched" : "not_bound" };
  }
  const firstError = rows.find((r) => r.status === "error");
  if (firstError !== undefined && rows.every((r) => r.status === "error")) {
    return { status: "fetch_failed", detail: unreadableDetail(firstError) };
  }
  const file = effectiveCodeowners(rows, provider);
  if (file?.content == null) {
    // No effective file: either every location is absent, or one the forge would read is unreadable
    // (`effectiveCodeowners` does not fall past it).
    const blocked = rows.find(
      (r) => CODEOWNERS_NAME.test(r.path) && (r.status === "error" || r.status === "over_cap"),
    );
    return blocked === undefined
      ? { status: "no_file" }
      : { status: "fetch_failed", detail: unreadableDetail(blocked) };
  }
  const match = ownersForPathWithLines(parseCodeowners(file.content, provider).rules, relPath);
  if (match === undefined) return { status: "no_match", file: file.path };
  const lastContributing = match.contributed.lastIndexOf(true);
  const line =
    match.owners.length > 0 && lastContributing >= 0
      ? (match.lines[lastContributing] as number)
      : (match.lines[match.lines.length - 1] as number);
  const contributing = match.lines.filter((_, i) => match.contributed[i] === true);
  const lines = match.owners.length > 0 && contributing.length > 0 ? contributing : [line];
  return { status: "found", owners: match.owners, file: file.path, line, lines };
}

/** A service in the service view (matched case-insensitively, shown as declared), with its owners. */
export function serviceWithOwners(
  db: Database,
  id: string,
): { readonly id: string; readonly owners: readonly Sourced<string>[] } | null {
  const want = id.toLowerCase();
  const views = buildServiceViews(db);
  // The exact id first: two declared ids may differ only by case.
  const view = views.find((v) => v.id === id) ?? views.find((v) => v.id.toLowerCase() === want);
  return view === undefined ? null : { id: view.id, owners: view.owners };
}

function serviceFor(db: Database, repoRoot: string): ServiceAnswer | null {
  const ids = servicesForRoot(db, repoRoot);
  const [id] = ids;
  if (id === undefined) return null;
  if (ids.length > 1) return { ambiguous: ids };
  return serviceWithOwners(db, id) ?? { id, owners: [] };
}

/**
 * `repoRoot` / `relPath` as `resolveOwnershipPath` returns them; a `\` in `relPath` is a separator. A
 * directory is matched as a directory (`src/`), so a trailing-slash rule such as `/src/` owns it.
 */
export function lookupFileOwner(
  db: Database,
  repoRoot: string,
  relPath: string,
  kind: "file" | "directory" = "file",
): FileOwnerAnswer {
  const rel = relPath.replaceAll("\\", "/");
  const repoUrn = repoUrnForRoot(db, repoRoot);
  const matchPath = kind === "directory" && rel !== "" && !rel.endsWith("/") ? `${rel}/` : rel;
  return {
    repoUrn,
    relPath: rel,
    codeowners: repoUrn === null ? { status: "no_repo" } : codeownersFor(db, repoUrn, matchPath),
    service: serviceFor(db, repoRoot),
  };
}
