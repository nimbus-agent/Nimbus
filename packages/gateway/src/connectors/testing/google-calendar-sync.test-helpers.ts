import type { SyncContext } from "../../sync/types.ts";
import { createOAuthConnectorTestSetup, requestUrlString } from "../../testing/bun-test-support.ts";
import {
  createGoogleCalendarSyncable,
  encodeGoogleCalendarCursor,
  type GoogleCalendarCursorV1,
} from "../google-calendar-sync.ts";

export const DAY = 86_400_000;
export const NOW = Date.UTC(2026, 10, 11, 12, 0, 0);
export const WINDOW_START = NOW - DAY;

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

export function gEvent(id: string, hoursFromNow: number, over: Record<string, unknown> = {}) {
  const start = new Date(NOW + hoursFromNow * 3_600_000).toISOString();
  const end = new Date(NOW + (hoursFromNow + 1) * 3_600_000).toISOString();
  return {
    id,
    status: "confirmed",
    summary: `Event ${id}`,
    start: { dateTime: start },
    end: { dateTime: end },
    organizer: { email: "o@x.com" },
    attendees: [{ self: true, responseStatus: "accepted" }],
    updated: "2026-11-10T00:00:00.000Z",
    ...over,
  };
}

export type Router = {
  calendars?: (url: URL) => Response;
  events?: Record<string, (url: URL) => Response>;
};

export async function setup(zone = "UTC"): Promise<{
  db: Awaited<ReturnType<typeof createOAuthConnectorTestSetup>>["db"];
  ctx: SyncContext;
  warnings: string[];
  run: (
    cursor: string | null,
    now?: number,
  ) => ReturnType<ReturnType<typeof createGoogleCalendarSyncable>["sync"]>;
}> {
  const { db, vault, ctx } = await createOAuthConnectorTestSetup("google", "google_calendar");
  await vault.set(
    "google_calendar.oauth",
    JSON.stringify({
      accessToken: "cal-token",
      refreshToken: "r",
      expiresAt: Date.now() + 3_600_000,
    }),
  );
  const warnings: string[] = [];
  const logged = {
    ...ctx,
    logger: {
      ...ctx.logger,
      warn: (_o: unknown, msg?: string) => {
        warnings.push(msg ?? "");
      },
    } as unknown as SyncContext["logger"],
  };
  const run = (cursor: string | null, now = NOW) =>
    createGoogleCalendarSyncable({ now: () => now, zone }).sync(logged, cursor);
  return { db, ctx: logged, warnings, run };
}

export function rows(db: Awaited<ReturnType<typeof setup>>["db"]): string[] {
  return (
    db
      .query("SELECT external_id FROM item WHERE service = 'google_calendar' ORDER BY external_id")
      .all() as { external_id: string }[]
  ).map((r) => r.external_id);
}

export function cursorOf(calendars: GoogleCalendarCursorV1["calendars"]): string {
  return encodeGoogleCalendarCursor({ v: 1, calendars });
}

export function listOf(...items: Record<string, unknown>[]): (url: URL) => Response {
  return () => json({ items });
}

export function eventPages(...pages: Array<{ items: unknown[]; next?: string; sync?: string }>) {
  let i = 0;
  return (): Response => {
    const p = pages[Math.min(i, pages.length - 1)];
    i += 1;
    return json({
      items: p?.items ?? [],
      ...(p?.next === undefined ? {} : { nextPageToken: p.next }),
      ...(p?.sync === undefined ? {} : { nextSyncToken: p.sync }),
    });
  };
}

/** One test file's own state. Call it once, at the top of the file. */
export function setupGoogleCalendarSyncTests() {
  const requests: URL[] = [];

  function install(router: Router): void {
    requests.length = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(requestUrlString(input));
      requests.push(url);
      if (url.pathname.endsWith("/users/me/calendarList")) {
        if (router.calendars === undefined) throw new Error("unexpected calendarList");
        return router.calendars(url);
      }
      const m = /\/calendars\/([^/]+)\/events$/.exec(url.pathname);
      const handler = m === null ? undefined : router.events?.[decodeURIComponent(m[1] ?? "")];
      if (handler === undefined) throw new Error(`unexpected fetch: ${url.toString()}`);
      return handler(url);
    }) as typeof fetch;
  }

  return { requests, install };
}
