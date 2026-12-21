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

/** The lower-cased address of a mail item's `From` header in its metadata, or null. */
// lane-census: scope=email service=gmail
export function fromAddress(metadata: Record<string, unknown> | undefined): string | null {
  const from = metadata?.["from"];
  if (typeof from !== "string") return null;
  return parseFromHeaderForPerson(from).email ?? null;
}

/** The author's email, or null when unknown. A throwing lookup is reported as `threw`. */
function authorEmail(
  authorId: string | null | undefined,
  personEmail: (personId: string) => string | null,
): { email: string | null; threw: boolean } {
  if (typeof authorId !== "string" || authorId === "") return { email: null, threw: false };
  try {
    const email: unknown = personEmail(authorId);
    return { email: typeof email === "string" ? email : null, threw: false };
  } catch {
    return { email: null, threw: true };
  }
}

/**
 * Is this indexed item customer data? Every item of a customer service is. A mail or chat item is
 * when its author is known and is not the owner. Mail whose author cannot be told is customer data
 * (fail closed); chat whose author cannot be told is not. An unknown service is not.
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
  let email = isMail ? fromAddress(row.metadata) : null;
  if (email === null) {
    const author = authorEmail(row.authorId, personEmail);
    if (author.threw) return isMail;
    email = author.email;
  }
  if (email === null) return isMail;
  return !isOwnSender(own, email);
}
