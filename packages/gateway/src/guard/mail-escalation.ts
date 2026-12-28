import type { Database } from "bun:sqlite";
import { extractToolInput } from "../engine/tool-input.ts";
import type { PlannedAction } from "../engine/types.ts";
import { oneLine } from "../extensions/install-plan-text.ts";
import { type Candidate, extractIdentifiers } from "./extract.ts";
import { type GuardContext, getGuardContext } from "./guard-context.ts";
import { guardIsOutOfDate } from "./guard-freshness.ts";
import { type GuardMatch, hashCandidate, lookupFingerprints, matchText } from "./match.ts";

/**
 * The customer-data guard's check of a mail send or draft (Phase 12 Wave 5, slice 4). When a message sends
 * customer data to someone it does not belong to, the executor asks the local owner to type
 * `GUARD_MAIL_CONFIRM_TEXT`, shows the records it came from (never the matched values), and lets neither a
 * delegate nor a standing rule answer. A record belongs to a recipient whose address it holds, so a reply that
 * quotes a customer's own ticket is an ordinary approval (owner decision 2026-12-22).
 *
 * The database is bound once at boot beside the guard context, not passed to each executor: every
 * `ToolExecutor` in the process is covered, and a new one cannot be built without the check.
 */

/** What the owner types to approve such a mail. */
export const GUARD_MAIL_CONFIRM_TEXT = "send customer data";

/** Records named in the prompt; the rest are counted. */
export const GUARD_MAIL_MAX_RECORDS = 20;

const MAIL_SUFFIX = /\.(?:mail\.send|message\.send|draft\.create)$/;

/**
 * Every action that puts a message's text or recipients into a mailbox, by type alone (I3): the connector rows
 * and the generic `email.*` types. A new row is covered by its name; the test holds every mail row to this.
 * `*.draft.send` is not one: it carries only a draft id (a stated bound).
 */
export function isMailEscalationType(actionType: string): boolean {
  return actionType === "email.send" || MAIL_SUFFIX.test(actionType);
}

/** The check's answer for one action. */
export type GuardMailVerdict =
  | { readonly escalate: false }
  | {
      readonly escalate: true;
      /** The audit row's `guard_matches`: how many matches, or that nothing could be checked. */
      readonly matches: number | "unchecked";
      /** What the owner is shown, one line each: a heading, then the records or why there are none. */
      readonly lines: readonly string[];
    };

const NOT_ESCALATED: GuardMailVerdict = Object.freeze({ escalate: false });

const UNCHECKED: GuardMailVerdict = Object.freeze({
  escalate: true,
  matches: "unchecked",
  lines: Object.freeze([
    "Customer data: not checked",
    "The customer-data guard is rebuilding or could not read its index; this message may hold customer data.",
  ]),
});

let boundDb: Database | undefined;

/** Called by the guard's boot with the index it fingerprints; tests bind and unbind their own. */
export function bindGuardMailDb(db: Database | undefined): void {
  boundDb = db;
}

/** The fields every mail tool takes its recipients in (the connectors' `sendArgs`). */
const RECIPIENT_FIELDS: ReadonlySet<string> = new Set(["to", "cc", "bcc"]);

interface MailText {
  readonly recipients: string[];
  readonly content: string[];
}

function collectStrings(v: unknown, out: string[]): void {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const e of v) collectStrings(e, out);
  else if (v !== null && typeof v === "object") collectStrings(Object.values(v), out);
}

/**
 * Every string in the tool input, whatever its field is called: a renamed field cannot go unchecked. Only the
 * input's own `to`, `cc` and `bcc` are recipients; the same names deeper down are content.
 */
function readMail(input: unknown): MailText {
  const mail: MailText = { recipients: [], content: [] };
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    collectStrings(input, mail.content);
    return mail;
  }
  for (const [k, v] of Object.entries(input)) {
    collectStrings(v, RECIPIENT_FIELDS.has(k.toLowerCase()) ? mail.recipients : mail.content);
  }
  return mail;
}

/**
 * True when mail programs could disagree on where a field's recipients begin and end: a control character, a
 * backslash, a quote beside a comment, or an address inside a quoted name (a sender that only splits on commas
 * would send to it).
 */
function isAmbiguous(field: string): boolean {
  if (/[\\\p{Cc}]/u.test(field)) return true;
  if (!field.includes('"')) return false;
  if (/[()]/.test(field)) return true;
  return (field.match(/"[^"]*"/g) ?? []).some((name) => /[^\s"]@[^\s"]/.test(name));
}

/** The one address of `jane@cust.com` or `Name <jane@cust.com>`; `undefined` unless all of it is understood. */
function addressOf(entry: string): Candidate | undefined {
  let address = entry;
  if (entry.endsWith(">")) {
    const open = entry.lastIndexOf("<");
    if (open === -1 || /[<>@]/.test(entry.slice(0, open))) return undefined;
    address = entry.slice(open + 1, -1);
  }
  const [found, ...more] = extractIdentifiers(address);
  const whole = found?.kind === "email" && found.start === 0 && found.end === address.length;
  return whole && more.length === 0 ? found : undefined;
}

/**
 * The recipients' addresses, or `undefined` when any part of a field is not surely one address (a bare name, a
 * longer address that only contains a known one, an open quote, `isAmbiguous`): then no one is known.
 */
function recipientAddresses(fields: readonly string[]): Candidate[] | undefined {
  const byAddress = new Map<string, Candidate>();
  for (const field of fields) {
    if (isAmbiguous(field)) return undefined;
    // A quoted name may hold commas; it is emptied, and its quotes stay so they cannot join two parts.
    for (const part of field.replace(/"[^"]*"/g, '""').split(/[,;]/)) {
      const entry = part.trim();
      if (entry === "") continue;
      const address = addressOf(entry);
      if (address === undefined) return undefined;
      byAddress.set(address.norm, address);
    }
  }
  return [...byAddress.values()];
}

/** The records that hold the address of EVERY recipient, so their content may go to all of them. */
function recordsOfAllRecipients(
  db: Database,
  ctx: GuardContext,
  addresses: readonly Candidate[] | undefined,
): ReadonlySet<string> {
  if (addresses === undefined || addresses.length === 0) return new Set();
  const hashed = addresses.map((c) => hashCandidate(ctx, c));
  const hits = lookupFingerprints(db, hashed);
  const [first, ...rest] = hashed.map((c) => new Set(hits.get(c.key)?.map((h) => h.itemId)));
  return new Set([...(first ?? [])].filter((id) => rest.every((ids) => ids.has(id))));
}

/** Named entities that can stand inside an address, a number or a name; any other is read as a space. */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  commat: "@",
  hyphen: "-",
  lowbar: "_",
  lpar: "(",
  num: "#",
  percnt: "%",
  period: ".",
  plus: "+",
  quot: '"',
  rpar: ")",
};

function decodeEntity(_whole: string, body: string): string {
  if (!body.startsWith("#")) return NAMED_ENTITIES[body.toLowerCase()] ?? " ";
  const hex = body[1] === "x" || body[1] === "X";
  const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
}

/** The index just past the comment or tag that opens at `open`, or -1 when it never closes. */
function markupEnd(text: string, open: number): number {
  if (text.startsWith("<!--", open)) {
    const close = text.indexOf("-->", open + 2); // `<!-->` is a whole comment
    return close === -1 ? -1 : close + 3;
  }
  let quote = "";
  for (let i = open + 1; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quote !== "") {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i + 1;
  }
  return -1;
}

/** `text` with each comment and tag replaced, a `<` or `>` in a comment or a quoted attribute included. */
function replaceMarkup(text: string, by: string): string {
  let out = "";
  let from = 0;
  for (let open = text.indexOf("<"); open !== -1; open = text.indexOf("<", from)) {
    const end = markupEnd(text, open);
    if (end === -1) break; // nothing after it closes either, so the scan stays linear
    out += text.slice(from, open) + by;
    from = end;
  }
  return out + text.slice(from);
}

const decodeEntities = (text: string): string =>
  text.replace(/&(#\d{1,64}|#x[\da-f]{1,64}|[a-z]\w{0,31}(?=;));?/gi, decodeEntity);

/** `%40` and the like, as a client decodes them in a link; only printable ASCII, which is all an address needs. */
const decodePercent = (text: string): string =>
  text.replace(/%([2-7][\da-f])/gi, (whole, hex: string) =>
    hex.toLowerCase() === "7f" ? whole : String.fromCodePoint(Number.parseInt(hex, 16)),
  );

/**
 * The ways a mail client could show `text`: as written, and as HTML with its entities decoded and its tags
 * read once as spaces (`<p>one</p><p>two</p>`) and once as nothing (`<b>jane</b>@cust.com`). Tags are found two
 * ways, since a stray quote or `<` in plain text makes the exact reading swallow what follows it.
 */
function readingsOf(text: string): ReadonlySet<string> {
  // A link's own address is in its tag (`href="mailto:jane&#64;cust.com"`), so the whole text is read decoded too.
  const decoded = decodeEntities(text);
  const readings = new Set([text, decoded, decodePercent(decoded)]);
  for (const by of [" ", ""]) {
    readings.add(decodeEntities(replaceMarkup(text, by)));
    readings.add(decodeEntities(text.replace(/<[^<>]*>/g, by)));
  }
  return readings;
}

function matchesIn(db: Database, ctx: GuardContext, strings: readonly string[]): GuardMatch[] {
  const seen = new Map<string, GuardMatch>();
  for (const s of strings) {
    for (const text of readingsOf(s)) {
      for (const m of matchText(db, ctx, text)) {
        // One count per matched value and record, not one per reading of the same text.
        const key = `${m.kind}\0${m.itemId}\0${text.slice(m.start, m.end).toLowerCase()}`;
        if (!seen.has(key)) seen.set(key, m);
      }
    }
  }
  return [...seen.values()];
}

/** One line per distinct record, in match order: its service and title, for the owner's eyes only. */
function recordLines(db: Database, matches: readonly GuardMatch[]): string[] {
  const records = new Map(matches.map((m) => [m.itemId, m.service]));
  const title = db.query("SELECT title FROM item WHERE id = ?");
  const lines = [...records].slice(0, GUARD_MAIL_MAX_RECORDS).map(([id, service]) => {
    const row = title.get(id) as { title: string } | null;
    return `- ${oneLine(service)} ${oneLine(row?.title ?? id)}`;
  });
  const more = records.size - lines.length;
  return more > 0 ? [...lines, `- and ${String(more)} more records`] : lines;
}

/**
 * Checks one action before its confirm phase. Fails closed: while the fingerprints are out of date, or when the
 * check itself fails, the send still needs the typed confirmation, and the prompt says it was not checked. With
 * no guard context there is no guard to ask: boot sets one or the gateway does not start.
 */
export function checkGuardMail(action: PlannedAction): GuardMailVerdict {
  if (!isMailEscalationType(action.type)) return NOT_ESCALATED;
  const ctx = getGuardContext();
  if (ctx === undefined) return NOT_ESCALATED;
  const db = boundDb;
  if (db === undefined) return UNCHECKED;
  try {
    if (guardIsOutOfDate(db, ctx.salt)) return UNCHECKED;
    const mail = readMail(extractToolInput(action));
    const addresses = recipientAddresses(mail.recipients);
    const theirs = recordsOfAllRecipients(db, ctx, addresses);
    // A recipient's own address or name on the address line is where the mail goes, not what it says. That is
    // known only when every field was understood: an address in a quoted name is content, and is not one.
    const isContent = (m: GuardMatch): boolean =>
      m.kind === "phone" || m.kind === "text" || (m.kind === "email" && addresses === undefined);
    const found = [
      ...matchesIn(db, ctx, mail.content),
      ...matchesIn(db, ctx, mail.recipients).filter(isContent),
    ];
    const matches = found.filter((m) => !theirs.has(m.itemId));
    if (matches.length === 0) return NOT_ESCALATED;
    return {
      escalate: true,
      matches: matches.length,
      lines: [
        "Customer data: a recipient is not in these records, which this message holds data from",
        ...recordLines(db, matches),
      ],
    };
  } catch {
    return UNCHECKED;
  }
}
