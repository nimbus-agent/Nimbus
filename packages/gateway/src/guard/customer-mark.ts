import { parseFromHeaderForPerson } from "../people/parse-from-header.ts";
import { isOwnSender, type OwnDomains } from "./own-domains.ts";

/** Services whose every item is a customer record. */
const CUSTOMER_SERVICES: ReadonlySet<string> = new Set([
  "zendesk",
  "intercom",
  "salesforce",
  "hubspot",
  "pipedrive",
  "stripe",
]);

const MAIL_SERVICES: ReadonlySet<string> = new Set(["gmail", "outlook"]);
const CHAT_SERVICES: ReadonlySet<string> = new Set(["slack", "teams", "discord"]);

export interface CustomerMarkRow {
  service: string;
  type: string;
  authorId?: string | null;
  metadata?: Record<string, unknown>;
}

function fromAddress(metadata: Record<string, unknown> | undefined): string | null {
  const from = metadata?.["from"];
  if (typeof from !== "string") return null;
  return parseFromHeaderForPerson(from).email ?? null;
}

function authorEmail(
  authorId: string | null | undefined,
  personEmail: (personId: string) => string | null,
): string | null {
  if (authorId === null || authorId === undefined || authorId === "") return null;
  return personEmail(authorId);
}

/**
 * Is this indexed item customer data? Every item of a customer service is. A mail or chat item is
 * when its author is known and is not the owner. An unknown author, or an unknown service, is not.
 */
export function isCustomerItem(
  row: CustomerMarkRow,
  own: OwnDomains,
  personEmail: (personId: string) => string | null,
): boolean {
  if (CUSTOMER_SERVICES.has(row.service)) return true;
  const isMail = MAIL_SERVICES.has(row.service) && row.type === "email";
  const isChat = CHAT_SERVICES.has(row.service) && row.type === "message";
  if (!isMail && !isChat) return false;
  const email =
    (isMail ? fromAddress(row.metadata) : null) ?? authorEmail(row.authorId, personEmail);
  return email !== null && !isOwnSender(own, email);
}
