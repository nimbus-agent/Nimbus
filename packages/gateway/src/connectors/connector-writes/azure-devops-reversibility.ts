// How the Azure DevOps ticket writes are undone, used by the ONE table in `reversibility.ts`: each of
// the three changes by its own tool, from the ticket as it was read before the change. An undo carries
// no revision; the gateway supplies the one its own prompt shows.
import { beforeReplyJson, requiredStringAt, stringAt } from "./before-select.ts";
import type { BeforeCaptures, ReversibilityDecl } from "./types.ts";

type Input = Readonly<Record<string, unknown>>;
type Entry = { readonly decl: ReversibilityDecl; readonly captures?: BeforeCaptures };

/** One capture holds 1 to 512 characters, so what is absent or does not fit has a word of its own. */
const CAPTURE_MAX = 512;
const NONE = "none";
const TOO_LONG = "long";
const NO_ADDRESS = "unknown";
const ADDRESS = /^[^\s@]+@[^\s@]+$/;

/** An undo by the same tool; `values` gives what to put back, or nothing when nothing changed. */
function undoneByItself(
  toolId: string,
  pick: (ticket: unknown) => Readonly<Record<string, string>>,
  keys: readonly string[],
  values: (input: Input, before: Input) => Record<string, unknown> | undefined,
): Entry {
  return {
    captures: { keys, pick: (reply) => pick(beforeReplyJson(reply)) },
    decl: {
      class: "reversible",
      inverse: toolId,
      fromBefore: keys,
      invert: (input, before) => {
        const { ticketId } = input;
        const back = typeof ticketId === "number" ? values(input, before) : undefined;
        return back === undefined ? undefined : { ticketId, ...back };
      },
    },
  };
}

function assigneeBefore(ticket: unknown): string {
  const address = stringAt(ticket, ["assigned_to", "address"]);
  if (address !== undefined) return ADDRESS.test(address) ? address : NO_ADDRESS;
  return stringAt(ticket, ["assigned_to", "name"]) === undefined ? NONE : NO_ADDRESS;
}

/** Nobody is `""`, for the tool as in this comparison; addresses are the same in any case. */
function assigneeBack({ assignee }: Input, { assignee: before }: Input) {
  if (typeof assignee !== "string" || typeof before !== "string" || before === NO_ADDRESS) {
    return undefined;
  }
  const back = before === NONE ? "" : before;
  return back.toLowerCase() === assignee.toLowerCase() ? undefined : { assignee: back };
}

function descriptionBefore(ticket: unknown): string {
  const description = stringAt(ticket, ["description", "text"]);
  if (description === undefined) return NONE;
  const format = requiredStringAt(ticket, ["description", "format"]);
  const kept = JSON.stringify({ description, format });
  return kept.length > CAPTURE_MAX ? TOO_LONG : kept;
}

function textsBack(input: Input, before: Input): Record<string, unknown> | undefined {
  const back: Record<string, unknown> = {};
  if (typeof input["title"] === "string" && input["title"] !== before["title"]) {
    back["title"] = before["title"];
  }
  if (typeof input["description"] === "string") {
    const kept = before["description"];
    if (typeof kept !== "string" || kept === TOO_LONG) return undefined;
    Object.assign(back, kept === NONE ? { description: "" } : JSON.parse(kept));
  }
  return Object.keys(back).length === 0 ? undefined : back;
}

const irreversible = (reason: string): Entry => ({ decl: { class: "irreversible", reason } });

export const AZURE_DEVOPS_REVERSIBILITY: Readonly<Record<string, Entry>> = Object.freeze({
  azure_devops_ticket_create: irreversible("Nimbus deletes no Azure DevOps ticket"),
  azure_devops_ticket_comment_add: irreversible("Nimbus deletes no Azure DevOps comment"),
  azure_devops_ticket_update: undoneByItself(
    "azure_devops_ticket_update",
    (ticket) => ({
      title: requiredStringAt(ticket, ["title"]),
      description: descriptionBefore(ticket),
    }),
    ["title", "description"],
    textsBack,
  ),
  azure_devops_ticket_state_set: undoneByItself(
    "azure_devops_ticket_state_set",
    (ticket) => ({ state: requiredStringAt(ticket, ["state"]) }),
    ["state"],
    ({ state }, before) => (state === before["state"] ? undefined : { state: before["state"] }),
  ),
  azure_devops_ticket_assign: undoneByItself(
    "azure_devops_ticket_assign",
    (ticket) => ({ assignee: assigneeBefore(ticket) }),
    ["assignee"],
    assigneeBack,
  ),
});
