/**
 * The one list of ticket trackers. Every reader that works across trackers takes its list from
 * here; where one reads only some of them, a field says which and why. A test in
 * `scripts/structure-audit/check-tracker-lists.test.ts` fails on a second list.
 */

import {
  AZURE_DEVOPS_TRACKER,
  type EpicTracker,
  type EpicTrackerId,
  JIRA_TRACKER,
  LINEAR_TRACKER,
  MONDAY_TRACKER,
} from "./epics.ts";

export type TrackerService = "jira" | "linear" | "monday" | "azure_devops" | "github";

/** A due value that names a calendar day, or one that names a moment. */
export type DueKind = "date" | "instant";

export type Tracker = {
  /** `item.service` and the connector id. */
  readonly service: TrackerService;
  readonly label: string;
  /**
   * How "open" is read. `status_category` rows are written by `workItemMetadata` and carry the
   * shared keys; `state` is GitHub's own `open` / `closed`.
   */
  readonly open: "status_category" | "state";
  /**
   * Jira, Linear and Azure DevOps rows hold a due day; a GitHub milestone `due_on` is a timestamp. A
   * monday.com row says which it has (`due_kind`).
   */
  readonly dueKind: DueKind;
  /** Whether the connector keeps a "my work" snapshot (`work_snapshot`). */
  readonly snapshot: boolean;
  /**
   * Whether `index rebody` waits for this tracker's rows to reach the current `meta_v`. False for
   * GitHub: an old issue row is never walked again, so listing it would keep rebody asking for ever.
   */
  readonly rebody: boolean;
  /**
   * The place of the tracker's issues in the source-kinds table. That order is older than this list,
   * and the frozen V74 migration pins it.
   */
  readonly sourceOrder: number;
  /**
   * The column of `person` with the account ids that the rows' `assignee_ids` hold, where the sync also stores the
   * assignees' names. `null`: it stores none.
   */
  readonly assigneeAccount: "jira_account_id" | "linear_member_id" | "azure_devops_id" | null;
  /** `null`: pre-mortem has no epic for this tracker. */
  readonly epic: EpicTracker | null;
};

/** The order here is the order briefs list trackers in. */
export const TRACKERS: readonly Tracker[] = Object.freeze(
  (
    [
      {
        service: "jira",
        label: "Jira",
        open: "status_category",
        dueKind: "date",
        snapshot: true,
        rebody: true,
        sourceOrder: 2,
        assigneeAccount: "jira_account_id",
        epic: JIRA_TRACKER,
      },
      {
        service: "linear",
        label: "Linear",
        open: "status_category",
        dueKind: "date",
        snapshot: true,
        rebody: true,
        sourceOrder: 1,
        assigneeAccount: "linear_member_id",
        epic: LINEAR_TRACKER,
      },
      {
        service: "monday",
        label: "monday.com",
        open: "status_category",
        dueKind: "date",
        snapshot: true,
        rebody: true,
        sourceOrder: 4,
        assigneeAccount: null,
        epic: MONDAY_TRACKER,
      },
      {
        service: "azure_devops",
        label: "Azure DevOps",
        open: "status_category",
        dueKind: "date",
        snapshot: true,
        rebody: true,
        sourceOrder: 5,
        assigneeAccount: "azure_devops_id",
        epic: AZURE_DEVOPS_TRACKER,
      },
      {
        service: "github",
        label: "GitHub",
        open: "state",
        dueKind: "instant",
        snapshot: true,
        rebody: false,
        sourceOrder: 3,
        assigneeAccount: null,
        epic: null,
      },
    ] satisfies Tracker[]
  ).map((t) => Object.freeze(t)),
);

export function trackerFor(service: string): Tracker | undefined {
  return TRACKERS.find((t) => t.service === service);
}

/** The trackers whose rows carry the shared status keys. */
export const STATUS_CATEGORY_TRACKERS: readonly Tracker[] = Object.freeze(
  TRACKERS.filter((t) => t.open === "status_category"),
);

export const SNAPSHOT_SERVICES: readonly TrackerService[] = Object.freeze(
  TRACKERS.filter((t) => t.snapshot).map((t) => t.service),
);

/** The `service:type` key of a tracker's ticket rows. */
export function issueType(t: Tracker): string {
  return `${t.service}:issue`;
}

export const EPIC_TRACKERS: readonly EpicTracker[] = Object.freeze(
  TRACKERS.flatMap((t) => (t.epic === null ? [] : [t.epic])),
);

/** By id, for a caller that already knows the tracker has epics. */
export const EPIC_TRACKER_BY_ID: Readonly<Record<EpicTrackerId, EpicTracker>> = Object.freeze({
  jira: JIRA_TRACKER,
  linear: LINEAR_TRACKER,
  monday: MONDAY_TRACKER,
  azure_devops: AZURE_DEVOPS_TRACKER,
});

/** The descriptor for an `item.service`, or `undefined` for a service pre-mortem does not cover. */
export function epicTrackerFor(service: string): EpicTracker | undefined {
  return EPIC_TRACKERS.find((t) => t.service === service);
}

/** "A", "A and B", "A, B and C". */
export function joinWords(words: readonly string[], conjunction: "and" | "or"): string {
  const last = words.at(-1) ?? "";
  if (words.length < 2) return last;
  return `${words.slice(0, -1).join(", ")} ${conjunction} ${last}`;
}

/**
 * Whether a ticket's due value is a day or a moment. A row may say so itself (`due_kind`), for a
 * tracker that has both; otherwise the tracker's own rule holds. An unlisted service stores dates.
 */
// lane-census: scope=issue service=jira,linear,monday,azure_devops,github
export function effectiveDueKind(
  service: string,
  meta: Readonly<Record<string, unknown>>,
): DueKind {
  const own = meta["due_kind"];
  if (own === "date" || own === "instant") return own;
  return trackerFor(service)?.dueKind ?? "date";
}
