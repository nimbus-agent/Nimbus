/** The live cascade over the open records, as `incident.list` and `incident.get` answer it. */

import type { CascadeGroup } from "../../incident/cascade.ts";
import { type CascadeInfo, readCascade } from "../../incident/cascade-read.ts";
import type { IncidentRpcCtx } from "./context.ts";

type CascadeMemberOut = CascadeGroup["members"][number] & Partial<CascadeInfo>;

export function groupOut(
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
