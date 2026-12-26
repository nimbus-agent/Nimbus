// packages/gateway/src/connectors/connector-writes/security-response.ts
// The four writes of a security incident (Phase 12 Wave 3): the Okta suspension and its lifting, Wave 4
// with a typed confirm that names the account's login, and the FireHydrant resolve and close, Wave 3.
// All `mesh`, each action type the connector's own `mutates`, each with a read of the target's state now.
// None is ever offered to the model or to an outside agent (`MODEL_NEVER_OFFERED_REASONS`).
import {
  arrayAt,
  beforeReplyJson,
  listAt,
  nonEmptyString,
  presentFields,
  requiredStringAt,
  stringAt,
} from "./before-select.ts";
import { confirmedCostRow as confirmedRow } from "./confirmed-cost-row.ts";
import {
  type BeforeStateField,
  type BeforeStateReader,
  type ConnectorWriteRow,
  row,
  textField,
  withBefore,
  withPreview,
} from "./types.ts";

// ---- Okta --------------------------------------------------------------------------------------

function selectOktaUser(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  return presentFields([
    ["Login", requiredStringAt(j, ["login"])],
    ["Status now", requiredStringAt(j, ["status"])],
    ["Last sign-in to Okta", stringAt(j, ["lastLogin"]) ?? "none"],
  ]);
}

const OKTA_READER: BeforeStateReader = {
  tool: "okta_user_get",
  argKeys: ["userId"],
  args: (input) => {
    const userId = nonEmptyString(input["userId"]);
    return userId === undefined ? undefined : { userId };
  },
  select: selectOktaUser,
};

const oktaRow = (change: "suspend" | "unsuspend", summary: string): ConnectorWriteRow =>
  // The login is typed, and the connector refuses it when it is not the login of `userId`.
  confirmedRow(
    `okta_user_${change}`,
    `okta.user.${change}`,
    {
      target: "Okta user {login}",
      summary,
      fields: [textField("login", "Login"), textField("userId", "Okta user id")],
    },
    `${change} {login}`,
    OKTA_READER,
  );

// ---- FireHydrant -------------------------------------------------------------------------------

const TICKETS_OVER: ReadonlySet<string> = new Set(["done", "cancelled"]);

/** The tickets still open with their titles, or `undefined` when the reply has no list of them. */
function openTickets(reply: unknown): string | undefined {
  const tickets = arrayAt(reply, ["tickets"]);
  if (tickets === undefined) return undefined;
  const open = tickets
    .filter((t) => !TICKETS_OVER.has(stringAt(t, ["state"]) ?? ""))
    .map((t) => stringAt(t, ["summary"]) ?? "(untitled)");
  const unread = stringAt(reply, ["ticketsNotShown"]);
  if (open.length === 0 && unread === undefined) return "none";
  return [
    String(open.length),
    open.length === 0 ? "" : `: ${open.join("; ")}`,
    unread === undefined ? "" : ` (and ${unread} tickets that were not read)`,
  ].join("");
}

function selectFirehydrant(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  return presentFields([
    ["Incident", requiredStringAt(j, ["name"])],
    ["Severity", stringAt(j, ["severity"])],
    ["Milestone now", stringAt(j, ["current_milestone"])],
    ["Services", listAt(j, ["services"])],
    ["Tickets still open", openTickets(j)],
  ]);
}

const firehydrantRow = (change: "resolve" | "close", summary: string): ConnectorWriteRow =>
  withBefore(
    withPreview(
      row(`firehydrant_incident_${change}`, `firehydrant.incident.${change}`, "mesh", 3),
      {
        target: "FireHydrant incident {incidentId}",
        summary,
        fields: [textField("incidentId", "Incident id")],
      },
    ),
    {
      tool: "firehydrant_incident_get",
      argKeys: ["incidentId"],
      args: (input) => {
        const incidentId = nonEmptyString(input["incidentId"]);
        return incidentId === undefined ? undefined : { incidentId };
      },
      select: selectFirehydrant,
    },
  );

export const SECURITY_RESPONSE_ROWS: readonly ConnectorWriteRow[] = [
  oktaRow("suspend", "Suspend Okta user {login}: no sign-in to Okta or the apps behind it"),
  oktaRow("unsuspend", "Lift the suspension of Okta user {login}"),
  firehydrantRow("resolve", "Resolve FireHydrant incident {incidentId}"),
  firehydrantRow("close", "Close FireHydrant incident {incidentId}"),
];
