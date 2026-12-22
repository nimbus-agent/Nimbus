import type { ExtensionManifest } from "../../extensions/manifest.ts";
import { baseManifest } from "./manifest-builder.ts";

// The sandbox policies of the mail (and iCloud calendar) connectors, spread into
// `FIRST_PARTY_MANIFESTS`. A host on a non-443 port is added at spawn time.

export const MAIL_FIRST_PARTY_MANIFESTS: Record<string, ExtensionManifest> = {
  // IMAP/SMTP (Tier-4 EMAIL). The IMAP/SMTP hosts are per-tenant and on non-443
  // ports (IMAP 993, SMTP 465/587). The static network list is empty; the
  // concrete <imap.host>:993 + <smtp.host>:<port> host:port entries are added at
  // spawn time by phase3AddImapMcp via manifestWithExtraNetworkHosts (host:port
  // syntax landed in the permissions validator for this connector class).
  imap: baseManifest("com.nimbus.imap", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  // Fastmail (Tier-4 EMAIL via JMAP). Pure HTTPS/443 to the fixed Fastmail
  // host — no per-tenant host, no non-443 port, so the static network list is
  // sufficient (the JMAP session/api/upload/download URLs are all under
  // api.fastmail.com).
  fastmail: baseManifest("com.nimbus.fastmail", {
    network: ["api.fastmail.com"],
    filesystem: { read: [], write: [] },
  }),

  // ProtonMail via ProtonMail Bridge (Tier-4 EMAIL). Bridge exposes local IMAP
  // (127.0.0.1:1143) + SMTP (127.0.0.1:1025) listeners; the concrete loopback
  // host:port entries are added at spawn time by phase3AddProtonmailMcp via
  // manifestWithExtraNetworkHosts. The static network list is empty.
  protonmail: baseManifest("com.nimbus.protonmail", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  // iCloud Mail (IMAP/SMTP) + iCloud Calendar (CalDAV) (Tier-4 EMAIL). The IMAP
  // (993) + SMTP (587) hosts are on non-443 ports, so their concrete
  // imap.mail.me.com:993 / smtp.mail.me.com:587 host:port entries are added at
  // spawn time by ensureAppleMcp via manifestWithExtraNetworkHosts (host:port
  // syntax, same as imap). caldav.icloud.com is the fixed 443 CalDAV bootstrap
  // host declared statically here. Calendar requests go to the per-account
  // p##-caldav.icloud.com partition that discovery returns. The ten listed are the ones the
  // connector's own nimbus.extension.json names; a higher partition is a Linux wildcard
  // (FIRST_PARTY_WILDCARD_HOSTS). macOS enforces only ports, so 443 reaches it there. Recorded in
  // connector-host-gaps.json.
  apple: baseManifest("com.nimbus.apple", {
    network: [
      "caldav.icloud.com",
      "p01-caldav.icloud.com",
      "p02-caldav.icloud.com",
      "p03-caldav.icloud.com",
      "p04-caldav.icloud.com",
      "p05-caldav.icloud.com",
      "p06-caldav.icloud.com",
      "p07-caldav.icloud.com",
      "p08-caldav.icloud.com",
      "p09-caldav.icloud.com",
      "p10-caldav.icloud.com",
    ],
    filesystem: { read: [], write: [] },
  }),
};
