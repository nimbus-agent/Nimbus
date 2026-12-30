/** How one Azure DevOps ticket ("work item") becomes an indexed row. */

import type { PersonSyncHints } from "../../people/person-types.ts";
import { plainTextFromHtmlLines } from "../../string/html-plain-text-lines.ts";
import type { SyncContext } from "../../sync/types.ts";
import { workItemMetadata } from "../../trackers/work-item.ts";
import { msFromIso, normalizeAzureStateCategory } from "../ticket-depth.ts";
import { asRecord, numberField, stringField } from "../unknown-record.ts";
import { ticketUrl } from "./org.ts";
import type { TicketTypes } from "./types.ts";

// Declared here: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "azure_devops";
const DAY_MS = 86_400_000;
const MAX_TITLE = 512;

export type AdoProject = { readonly id: string; readonly name: string };

export type TicketPlace = {
  readonly org: string;
  readonly project: AdoProject;
  readonly types: TicketTypes;
  readonly now: number;
};

type Fields = Record<string, unknown>;

const time = (fields: Fields, name: string): number | undefined =>
  msFromIso(stringField(fields, name));

/** One long text; Azure DevOps says beside the fields which of them hold Markdown and not HTML. */
function longText(ticket: Fields, fields: Fields, name: string): string {
  const raw = stringField(fields, name) ?? "";
  const format = asRecord(ticket["multilineFieldsFormat"])?.[name];
  return format === "markdown" ? raw.trim() : plainTextFromHtmlLines(raw);
}

/** A bug keeps its text in the steps to reproduce it, and leaves the description empty. */
function bodyOf(ticket: Fields, fields: Fields): string {
  return [
    "System.Description",
    "Microsoft.VSTS.TCM.ReproSteps",
    "Microsoft.VSTS.Common.AcceptanceCriteria",
  ]
    .map((name) => longText(ticket, fields, name))
    .filter((text) => text !== "")
    .join("\n\n");
}

/**
 * The due day. Azure DevOps stores the midnight that begins it in the time zone of whoever set it, so the nearest
 * midnight in UTC is the day that was meant (not for the zones more than 12 hours ahead of UTC).
 */
function dueDay(fields: Fields): number | undefined {
  const at =
    time(fields, "Microsoft.VSTS.Scheduling.DueDate") ??
    time(fields, "Microsoft.VSTS.Scheduling.TargetDate");
  return at === undefined ? undefined : Math.round(at / DAY_MS) * DAY_MS;
}

/** The person row of an identity; a group is no person. */
function personOf(ctx: Pick<SyncContext, "resolvePerson">, raw: unknown): string | null {
  const identity = asRecord(raw);
  const id = stringField(identity ?? {}, "id") ?? "";
  if (identity === undefined || id === "" || identity["isContainer"] === true) return null;
  const hints: PersonSyncHints = { azureDevopsId: id };
  const account = stringField(identity, "uniqueName") ?? "";
  if (account.includes("@")) hints.canonicalEmail = account;
  const name = stringField(identity, "displayName") ?? "";
  if (name !== "") hints.displayName = name;
  return ctx.resolvePerson(hints);
}

/** The assignee's id; nobody when the field is missing, which is how Azure DevOps says so. */
function assigneeIds(ctx: Pick<SyncContext, "resolvePerson">, raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return [];
  const id = stringField(asRecord(raw) ?? {}, "id") ?? "";
  if (id === "") return undefined;
  personOf(ctx, raw);
  return [id];
}

/** Writes one ticket and returns its external id; `null` for a hidden type, or a ticket without a number. */
export function upsertTicket(
  ctx: Pick<SyncContext, "resolvePerson" | "upsertItem">,
  ticket: Record<string, unknown>,
  { org, project, types, now }: TicketPlace,
): string | null {
  const fields = asRecord(ticket["fields"]);
  const id = numberField(ticket, "id") ?? 0;
  if (fields === undefined || !Number.isSafeInteger(id) || id < 1) return null;
  const type = stringField(fields, "System.WorkItemType") ?? "";
  if (types.hidden.has(type)) return null;

  const state = stringField(fields, "System.State") ?? "";
  const rawCategory = types.category(type, state);
  const statusCategory = normalizeAzureStateCategory(rawCategory);
  const closed = statusCategory === "done" || statusCategory === "canceled";
  const url = ticketUrl(org, project.name, id);
  const externalId = String(id);
  const parent = numberField(fields, "System.Parent");
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "issue",
    externalId,
    title: `#${externalId} ${stringField(fields, "System.Title") ?? ""}`.trim().slice(0, MAX_TITLE),
    body: bodyOf(ticket, fields),
    url,
    canonicalUrl: url,
    modifiedAt: time(fields, "System.ChangedDate") ?? now,
    authorId: personOf(ctx, fields["System.CreatedBy"]),
    metadata: {
      ado_project_id: project.id,
      ado_project: project.name,
      ...workItemMetadata({
        issueType: type,
        status: state,
        statusCategoryRaw: rawCategory,
        statusCategory,
        createdAtMs: time(fields, "System.CreatedDate"),
        resolvedAtMs: closed
          ? (time(fields, "Microsoft.VSTS.Common.ClosedDate") ??
            time(fields, "Microsoft.VSTS.Common.StateChangeDate"))
          : undefined,
        dueAtMs: dueDay(fields),
        parentKey: parent === undefined ? undefined : String(parent),
        assigneeIds: assigneeIds(ctx, fields["System.AssignedTo"]),
      }),
    },
    pinned: false,
    syncedAt: now,
  });
  return externalId;
}
