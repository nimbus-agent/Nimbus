// Whom the model may assign an Azure DevOps ticket to. Azure takes a sign-in address, and a text the
// model has read can hold any address. So the address must belong to exactly one person whom Nimbus
// knows from Azure DevOps itself. The refusal names nobody: the people lookup gives the candidates.

import type { Database } from "bun:sqlite";

export const AZURE_ASSIGNEE_REFUSAL =
  "a ticket can be assigned only to one person Nimbus knows from Azure DevOps, by the exact sign-in address; look the person up first, or ask the owner";

const ASSIGN_ROW = "azure_devops_ticket_assign";

function isOneKnownPerson(index: Database, address: string): boolean {
  const rows = index
    .query(
      `SELECT id FROM person
        WHERE azure_devops_id IS NOT NULL AND azure_devops_id <> ''
          AND lower(canonical_email) = lower(?)
        LIMIT 2`,
    )
    .all(address);
  return rows.length === 1;
}

/** Why the model may not assign to this address, or `undefined`. An index that cannot be read refuses. */
export function azureAssigneeRefusal(
  toolId: string,
  input: Readonly<Record<string, unknown>>,
  index: Database | undefined,
): string | undefined {
  if (toolId !== ASSIGN_ROW) return undefined;
  const address = Object.hasOwn(input, "assignee") ? input["assignee"] : undefined;
  if (address === "") return undefined;
  if (typeof address !== "string" || index === undefined) return AZURE_ASSIGNEE_REFUSAL;
  try {
    return isOneKnownPerson(index, address) ? undefined : AZURE_ASSIGNEE_REFUSAL;
  } catch {
    return AZURE_ASSIGNEE_REFUSAL;
  }
}
