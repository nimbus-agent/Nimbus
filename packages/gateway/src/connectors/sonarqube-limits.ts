/** How much of SonarQube one read takes, and how a run says that something was left out. */
import type { SyncContext } from "../sync/types.ts";

/** The largest `ps` the three searches accept. */
export const PAGE_SIZE = 500;
export const MAX_PAGES = 20;
/** `issues/search` refuses results past this number (`p * ps`). */
export const RESULT_CAP = PAGE_SIZE * MAX_PAGES;

export type TruncationReason =
  | "project_issue_limit"
  | "project_hotspot_limit"
  | "project_list_limit";

/** What a run left out: each one is logged, and the first is the run's `truncated` reason. */
export class Truncation {
  reason: TruncationReason | undefined;

  constructor(private readonly logger: SyncContext["logger"]) {}

  /** Notes a listing whose `total` is past what was read. No projects: the project list itself. */
  check(reason: TruncationReason, total: number, projectKeys: readonly string[] = []): void {
    if (total <= RESULT_CAP) return;
    this.reason ??= reason;
    let of = "the project list";
    if (projectKeys.length === 1) of = `project ${projectKeys[0]}`;
    if (projectKeys.length > 1) of = `${String(projectKeys.length)} projects read together`;
    this.logger.warn(
      { serviceId: "sonarqube", reason, projectKeys, total, readLimit: RESULT_CAP },
      `sonarqube read ${String(RESULT_CAP)} of ${String(total)} entries of ${of}; nothing is removed for the part that was cut off`,
    );
  }
}

/** `paging.total` as far as paging needs it: 0 when it is missing or odd. */
export function pagingTotal(paging: unknown): number {
  const total =
    typeof paging === "object" && paging !== null && "total" in paging ? paging.total : undefined;
  return typeof total === "number" && Number.isFinite(total) ? Math.trunc(total) : 0;
}
