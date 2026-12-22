/** The live cascade over the open records, as `incident.list` and `incident.get` answer it. */

import { renderCascadeSection } from "../../agents/_lib/incident-render.ts";
import { type CascadeGroup, groupOf } from "../../incident/cascade.ts";
import { type CascadeInfo, readCascade } from "../../incident/cascade-read.ts";
import type { IncidentRpcCtx } from "./context.ts";

type CascadeMemberOut = CascadeGroup["members"][number] & Partial<CascadeInfo>;

function groupOut(
  g: CascadeGroup,
  info: ReadonlyMap<string, CascadeInfo>,
): Omit<CascadeGroup, "members"> & { readonly members: readonly CascadeMemberOut[] } {
  return {
    ...g,
    members: g.members.map((m) => ({ ...m, ...info.get(m.recordId) })),
  };
}

/** The open cascade groups, or `null` when the open records could not be read (the caller says so). */
export function cascadeGroups(ctx: IncidentRpcCtx): unknown {
  try {
    const view = readCascade(ctx.db, ctx.dependsOn());
    return view.groups.map((g) => groupOut(g, view.info));
  } catch {
    return null;
  }
}

/** Where one record stands in the live cascade, with the block as `incident show` prints it. */
export function cascadeOf(ctx: IncidentRpcCtx, recordId: string): unknown {
  try {
    const view = readCascade(ctx.db, ctx.dependsOn());
    const group = groupOf(view.groups, recordId);
    if (group === null) return null;
    const me = group.members.find((m) => m.recordId === recordId);
    return {
      status: "ok",
      role: me?.role ?? "downstream",
      rootRecordId: group.root,
      group: groupOut(group, view.info),
      truncated: view.truncated,
      markdown: renderCascadeSection(group, recordId, view.info, view.truncated),
    };
  } catch {
    return { status: "unavailable" };
  }
}
