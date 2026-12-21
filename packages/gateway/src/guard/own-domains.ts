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
  "yahoo.co.uk",
  "ymail.com",
  "outlook.fr",
  "outlook.de",
  "hotmail.co.uk",
  "hotmail.fr",
  "hotmail.de",
  "live.co.uk",
  "msn.com",
  "hey.com",
  "pm.me",
  "protonmail.ch",
  "zoho.com",
  "mail.com",
  "yandex.com",
  "yandex.ru",
  "mail.ru",
  "qq.com",
  "163.com",
  "web.de",
  "t-online.de",
  "att.net",
  "comcast.net",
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
  if (at <= 0 || at !== address.indexOf("@") || at === address.length - 1 || /\s/.test(address)) {
    return null;
  }
  return { address, domain: address.slice(at + 1) };
}

/** A configured entry as a domain (leading `@` or `*.` stripped), or null when it cannot be one. */
function configuredDomain(raw: string): string | null {
  const d = raw.trim().toLowerCase().replace(/^@/, "").replace(/^\*\./, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) || isPublicWebmail(d)) return null;
  return d;
}

export function resolveOwnDomains(
  input: {
    gitEmail: string | null;
    recorded: readonly string[];
    configured: readonly string[];
  },
  warn: (message: string) => void = () => {},
): OwnDomains {
  const domains = new Set<string>();
  const addresses = new Set<string>();
  // A mailbox profile address is only ever that one address: whole-domain trust must not hang on a
  // webmail list being complete.
  for (const raw of input.recorded) {
    const e = asEmail(raw);
    if (e !== null) addresses.add(e.address);
  }
  const git = input.gitEmail === null ? null : asEmail(input.gitEmail);
  if (git !== null) {
    addresses.add(git.address);
    if (!isPublicWebmail(git.domain)) domains.add(git.domain);
  }
  for (const c of input.configured) {
    const d = configuredDomain(c);
    if (d === null) warn(`[guard].own_domains: ignoring "${c}" (not a usable, non-webmail domain)`);
    else domains.add(d);
  }
  return { domains, addresses };
}

const warnedEntries = new Set<string>();

/** Clears the once-per-process warning memory. For tests only. */
export function resetOwnDomainWarningsForTests(): void {
  warnedEntries.clear();
}

function warnOnceToStderr(message: string): void {
  if (warnedEntries.has(message)) return;
  warnedEntries.add(message);
  process.stderr.write(`nimbus: ${message}\n`);
}

export function loadOwnDomains(
  db: Database,
  configured: readonly string[],
  gitEmail: string | null,
  warn: (message: string) => void = warnOnceToStderr,
): OwnDomains {
  const rows = db.query("SELECT address FROM guard_own_address").all() as { address: string }[];
  return resolveOwnDomains({ gitEmail, recorded: rows.map((r) => r.address), configured }, warn);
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
