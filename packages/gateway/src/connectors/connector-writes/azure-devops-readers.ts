// What an Azure DevOps change's prompt shows of the ticket or project as it is now. The three
// changes of a ticket also send the revision that was shown: Azure DevOps refuses an older one.
import {
  arrayAt,
  beforeReplyJson,
  codePointLength,
  requiredStringAt,
  stringAt,
} from "./before-select.ts";
import type { BeforeStateField, BeforeStateGuard, BeforeStateReader } from "./types.ts";

const SHOWN_CHARACTERS = 500;

function ticketFields(ticket: unknown): BeforeStateField[] {
  const id = requiredStringAt(ticket, ["id"]);
  const name = `${requiredStringAt(ticket, ["type"])} ${id}: ${requiredStringAt(ticket, ["title"])}`;
  return [
    { label: "Ticket", value: name },
    { label: "Project", value: requiredStringAt(ticket, ["project"]) },
  ];
}

/** The text a change replaces, cut, with its whole length: a bug's is its repro steps. */
function textNow(ticket: unknown): BeforeStateField {
  const text = stringAt(ticket, ["description", "text"]);
  if (text === undefined) return { label: "Description now", value: "(none)" };
  const steps = stringAt(ticket, ["description", "field"]) === "repro_steps";
  const format = stringAt(ticket, ["description", "format"]) === "markdown" ? "Markdown" : "HTML";
  const length = requiredStringAt(ticket, ["description", "length"]);
  const head = [...text].slice(0, SHOWN_CHARACTERS).join("");
  return {
    label: `${steps ? "Repro steps" : "Description"} now (${length} characters, ${format})`,
    value: codePointLength(text) > SHOWN_CHARACTERS ? `${head}…` : head,
  };
}

function assignedNow(ticket: unknown): string {
  const name = stringAt(ticket, ["assigned_to", "name"]);
  const address = stringAt(ticket, ["assigned_to", "address"]);
  if (name === undefined && address === undefined) return "(nobody)";
  return `${name ?? "(no name)"} (${address ?? "no address"})`;
}

/** An edit the connector would refuse after the approval is refused before anyone is asked. */
export const AZURE_EMPTY_UPDATE_GUARD: BeforeStateGuard = {
  reason:
    "azure_devops_ticket_update needs a new title, a new description or both; format goes with a description only",
  appliesTo: ({ title, description, format }) =>
    description === undefined && (title === undefined || format !== undefined),
  allows: () => false,
};

type Picked = Readonly<Record<string, unknown>>;

function ticketReader(
  extraArgKeys: readonly string[],
  replaced: (ticket: unknown, picked: Picked) => readonly BeforeStateField[],
): BeforeStateReader {
  return {
    tool: "azure_devops_ticket_get",
    argKeys: ["ticketId", ...extraArgKeys],
    args: (input) => ({ ticketId: input["ticketId"] }),
    select: (reply, picked) => {
      const ticket = beforeReplyJson(reply);
      return [...ticketFields(ticket), ...replaced(ticket, picked)];
    },
  };
}

function changeReader(
  extraArgKeys: readonly string[],
  replaced: (ticket: unknown, picked: Picked) => readonly BeforeStateField[],
): BeforeStateReader {
  return {
    ...ticketReader(extraArgKeys, replaced),
    pin: (reply) => requiredStringAt(beforeReplyJson(reply), ["revision"]),
    pinAs: "revision",
  };
}

export const AZURE_COMMENT_READER = ticketReader([], () => []);

export const AZURE_UPDATE_READER: BeforeStateReader = {
  ...changeReader(["title", "description", "format"], (ticket, picked) =>
    picked["description"] === undefined ? [] : [textNow(ticket)],
  ),
  guard: AZURE_EMPTY_UPDATE_GUARD,
};

export const AZURE_STATE_READER = changeReader([], (ticket) => [
  { label: "State now", value: requiredStringAt(ticket, ["state"]) },
]);

export const AZURE_ASSIGN_READER = changeReader([], (ticket) => [
  { label: "Assigned now", value: assignedNow(ticket) },
]);

/** For a new ticket there is none to read: whether the project has the type, as it writes it. */
export const AZURE_TYPE_READER: BeforeStateReader = {
  tool: "azure_devops_ticket_type_list",
  argKeys: ["project", "type"],
  args: (input) => ({ project: input["project"] }),
  select: (reply, picked) => {
    const wanted = String(picked["type"]).toLowerCase();
    const found = (arrayAt(beforeReplyJson(reply), ["types"]) ?? [])
      .map((type) => requiredStringAt(type, ["name"]))
      .find((name) => name.toLowerCase() === wanted);
    return [{ label: "Type", value: found ?? "this project has no such type in use" }];
  },
};
