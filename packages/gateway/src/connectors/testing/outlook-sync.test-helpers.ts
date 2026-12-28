import { requestUrlString } from "../../testing/bun-test-support.ts";

export type FetchInput = string | URL | Request;

/**
 * Mail-focused tests answer EVERY url with a message page. Since MB2b the syncable also asks for the
 * calendar, and a message page read as events would overwrite the mail rows, so the calendar request
 * gets an empty (settled) page here. Calendar behaviour has its own tests.
 */
export function withEmptyCalendar(inner: typeof fetch): typeof fetch {
  return (async (input: FetchInput, init?: RequestInit) => {
    if (requestUrlString(input).includes("/calendarView/")) {
      return new Response(
        JSON.stringify({
          value: [],
          "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/calendarView/delta?token=end",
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
