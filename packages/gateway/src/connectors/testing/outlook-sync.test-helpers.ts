import { requestUrlString } from "../../testing/bun-test-support.ts";

export type FetchInput = string | URL | Request;

const EMPTY_STREAMS = [
  "/calendarView/",
  "/mailFolders/sentitems/",
  "/mailFolders/archive/",
  "/me?",
];

/**
 * Inbox-focused tests answer EVERY url with a message page. The syncable also asks for the calendar,
 * for Sent and Archive and for the owner's address, and a message page read there would write the
 * rows again, so those requests get an empty (settled) page here. Each has its own tests.
 */
export function inboxOnly(inner: typeof fetch): typeof fetch {
  return (async (input: FetchInput, init?: RequestInit) => {
    const url = requestUrlString(input);
    if (EMPTY_STREAMS.some((part) => url.includes(part))) {
      return new Response(
        JSON.stringify({
          value: [],
          "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/other/delta?token=end",
        }),
        { status: 200 },
      );
    }
    return inner(input, init);
  }) as typeof fetch;
}

/** Builds a minimal Graph delta response with a deltaLink (no more pages). */
export function deltaResponse(messages: unknown[]): Response {
  return new Response(
    JSON.stringify({
      value: messages,
      "@odata.deltaLink":
        "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?token=end",
    }),
    { status: 200 },
  );
}
