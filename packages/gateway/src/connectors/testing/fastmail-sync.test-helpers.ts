import { createStubVault, type SyncTestFetchParams } from "../connector-sync-test-helpers.ts";
import { createFastmailSyncable } from "../fastmail-sync.ts";

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function makeSession(overrides: Record<string, unknown> = {}): unknown {
  return {
    apiUrl: "https://jmap.fastmail.com/api/",
    primaryAccounts: {
      "urn:ietf:params:jmap:mail": "acct-123",
    },
    ...overrides,
  };
}

export function makeEmailsResponse(emails: unknown[]): unknown {
  return {
    methodResponses: [
      ["Email/query", { accountId: "acct-123", ids: emails.map((_, i) => `id-${i}`) }, "q"],
      [
        "Email/get",
        {
          accountId: "acct-123",
          list: emails,
        },
        "e",
      ],
    ],
  };
}

export function makeEmail(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const nowMs = Date.now();
  const receivedAt = new Date(nowMs - 3600_000).toISOString();
  return {
    id: "email-abc-1",
    messageId: ["<msg-1@example.com>"],
    subject: "Hello World",
    from: [{ name: "Alice", email: "alice@example.com" }],
    to: [{ email: "bob@example.com" }],
    cc: [],
    receivedAt,
    attachments: [],
    preview: "Short preview",
    textBody: [],
    bodyValues: {},
    ...overrides,
  };
}

/** Vault with api_token set but no custom base_url. */
export function tokenVault(token = "fm-test-token"): ReturnType<typeof createStubVault> {
  return createStubVault({
    "fastmail.api_token": token,
    "fastmail.base_url": null,
  });
}

/** Two-call fetch fake: first call returns session JSON, second returns emails JSON. */
export function twoCallFetch(
  sessionBody: unknown,
  emailsBody: unknown,
  sessionStatus = 200,
  emailsStatus = 200,
): typeof fetch {
  let callCount = 0;
  return (async (
    _input: SyncTestFetchParams[0],
    _init?: SyncTestFetchParams[1],
  ): Promise<Response> => {
    callCount++;
    if (callCount === 1) {
      return new Response(sessionStatus === 200 ? JSON.stringify(sessionBody) : "error", {
        status: sessionStatus,
      });
    }
    return new Response(emailsStatus === 200 ? JSON.stringify(emailsBody) : "error", {
      status: emailsStatus,
    });
  }) as typeof fetch;
}

/** A syncable with a no-op MCP runner. */
export function makeSyncable() {
  return createFastmailSyncable({ ensureFastmailMcpRunning: async () => {} });
}
