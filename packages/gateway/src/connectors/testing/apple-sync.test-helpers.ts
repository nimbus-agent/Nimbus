import type { AppleEventFetcher, AppleEventFetchOutcome } from "../_lib/apple-caldav-fetch.ts";
import type { AppleSyncableOptions } from "../apple-sync.ts";
import { createStubVault } from "../connector-sync-test-helpers.ts";
import type { ImapMessageInput } from "../imap-email-mapping.ts";
import type { ImapFetchOutcome } from "../imap-sync.ts";

// ─── Mail Fixtures ────────────────────────────────────────────────────────────

export function makeMessage(overrides: Partial<ImapMessageInput> = {}): ImapMessageInput {
  return {
    uid: 1,
    mailbox: "INBOX",
    uidValidity: "99",
    messageId: "<msg-1@icloud.com>",
    subject: "Test subject",
    date: new Date(Date.now() - 3_600_000).toISOString(),
    from: ["sender@icloud.com"],
    to: ["recipient@example.com"],
    cc: [],
    attachments: [],
    preview: "Short preview text",
    ...overrides,
  };
}

/** A fake IMAP fetcher that returns `messages` immediately (no network). */
export function fakeFetcher(messages: ImapMessageInput[]): AppleSyncableOptions["fetchMessages"] {
  return async (_config, _limit): Promise<ImapFetchOutcome> => ({
    ok: true,
    messages,
  });
}

/** A fake CalDAV fetcher returning the given calendar entries. */
export function fakeEventFetcher(entries: { calendar: string; ics: string }[]): AppleEventFetcher {
  return async (): Promise<AppleEventFetchOutcome> => ({
    ok: true,
    events: entries,
  });
}

/** No-op CalDAV fetcher (returns zero events, no error). */
export function noopEventFetcher(): AppleEventFetcher {
  return fakeEventFetcher([]);
}

/** Vault with both required secrets present. */
export function credsVault(email = "user@icloud.com", appPw = "xxxx-yyyy-zzzz-aaaa") {
  return createStubVault({
    "apple.icloud_email": email,
    "apple.icloud_app_password": appPw,
  });
}

/** Vault with no apple secrets (simulates unconfigured connector). */
export function emptyVault() {
  return createStubVault({
    "apple.icloud_email": null,
    "apple.icloud_app_password": null,
  });
}
