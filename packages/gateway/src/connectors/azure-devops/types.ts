/** The ticket types of one project: which states each has, and which types are not tickets to a reader. */

import { unexpectedAnswer } from "../../sync/request-failed.ts";
import { extractRecords, stringField } from "../unknown-record.ts";
import type { AdoAsk } from "./request.ts";

/** Microsoft's own list of types that its boards do not show: test cases, code reviews, feedback requests. */
const HIDDEN_CATEGORY = "Microsoft.HiddenCategory";
const CLOSED: ReadonlySet<string> = new Set(["Completed", "Removed"]);

export type TicketTypes = {
  readonly hidden: ReadonlySet<string>;
  /** `Proposed`, `InProgress`, `Resolved`, `Completed` or `Removed`; the same state may differ per type. */
  category(type: string, state: string): string | undefined;
  /** The states that mean "closed" in every type that has them. */
  readonly closedStates: readonly string[];
};

function closedInEveryType(byType: ReadonlyMap<string, ReadonlyMap<string, string>>): string[] {
  const closed = new Map<string, boolean>();
  for (const states of byType.values()) {
    for (const [state, category] of states) {
      closed.set(state, (closed.get(state) ?? true) && CLOSED.has(category));
    }
  }
  return [...closed].flatMap(([state, always]) => (always ? [state] : []));
}

export async function readTicketTypes(ask: AdoAsk, projectId: string): Promise<TicketTypes> {
  const what = "Azure DevOps ticket types";
  const wit = [projectId, "_apis", "wit"];
  const types = extractRecords(
    (await ask(what, { path: [...wit, "workitemtypes"] })).data,
    "value",
  );
  const { data } = await ask(what, { path: [...wit, "workitemtypecategories"] });
  if (types.length === 0 || !Array.isArray(data["value"])) throw unexpectedAnswer(what);

  const byType = new Map(
    types.map((type) => [
      stringField(type, "name") ?? "",
      new Map(
        extractRecords(type, "states").map((s) => [
          stringField(s, "name") ?? "",
          stringField(s, "category") ?? "",
        ]),
      ),
    ]),
  );
  const hidden = extractRecords(data, "value")
    .filter((category) => category["referenceName"] === HIDDEN_CATEGORY)
    .flatMap((category) => extractRecords(category, "workItemTypes"))
    .flatMap((type) => stringField(type, "name") ?? []);
  return {
    hidden: new Set(hidden),
    category: (type, state) => byType.get(type)?.get(state),
    closedStates: closedInEveryType(byType),
  };
}
