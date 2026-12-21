import type { Database } from "bun:sqlite";
import { dbRun } from "../db/write.ts";
import { normalizeEmail } from "../people/person-store.ts";

/** What counts as the owner's own mail: whole domains, plus single addresses on shared webmail. */
export interface OwnDomains {
  readonly domains: ReadonlySet<string>;
  readonly addresses: ReadonlySet<string>;
}

/** Shared mailbox providers: a domain here belongs to everyone, so it is never an "own" domain. */
export const PUBLIC_WEBMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "yahoo.com",
  "icloud.com",
  "me.com",
  "proton.me",
  "protonmail.com",
  "aol.com",
  "fastmail.com",
]);

const GMX = /^gmx\.[a-z]+(\.[a-z]+)*$/;

export function isPublicWebmail(domain: string): boolean {
  const d = domain.trim().toLowerCase();
  return PUBLIC_WEBMAIL_DOMAINS.has(d) || GMX.test(d);
}

/** Lower-cased address, or null when it is not a plain `local@domain`. */
function asEmail(raw: string): { address: string; domain: string } | null {
  const address = normalizeEmail(raw);
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1 || /\s/.test(address)) return null;
  return { address, domain: address.slice(at + 1) };
}

export function resolveOwnDomains(input: {
  gitEmail: string | null;
  recorded: readonly string[];
  configured: readonly string[];
}): OwnDomains {
  const domains = new Set<string>();
  const addresses = new Set<string>();
  const raws = input.gitEmail === null ? input.recorded : [input.gitEmail, ...input.recorded];
  for (const raw of raws) {
    const e = asEmail(raw);
    if (e === null) continue;
    addresses.add(e.address);
    if (!isPublicWebmail(e.domain)) domains.add(e.domain);
  }
  for (const c of input.configured) {
    const d = c.trim().toLowerCase();
    if (d !== "" && !d.includes("@") && !isPublicWebmail(d)) domains.add(d);
  }
  return { domains, addresses };
}

export function loadOwnDomains(
  db: Database,
  configured: readonly string[],
  gitEmail: string | null,
): OwnDomains {
  const rows = db.query("SELECT address FROM guard_own_address").all() as { address: string }[];
  return resolveOwnDomains({ gitEmail, recorded: rows.map((r) => r.address), configured });
}

/**
 * Remember an address that is the owner's own (e.g. the Gmail profile address). Returns true when
 * the address was new. Anything that is not an email is ignored.
 */
export function recordOwnAddress(db: Database, address: string, source: string): boolean {
  const e = asEmail(address);
  if (e === null) return false;
  const res = dbRun(db, "INSERT OR IGNORE INTO guard_own_address (address, source) VALUES (?, ?)", [
    e.address,
    source,
  ]);
  return res.changes > 0;
}

export function isOwnSender(own: OwnDomains, email: string): boolean {
  const e = asEmail(email);
  if (e === null) return false;
  return own.addresses.has(e.address) || own.domains.has(e.domain);
}
