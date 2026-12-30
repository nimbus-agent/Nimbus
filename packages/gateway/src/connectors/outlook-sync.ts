import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { gatewayZone } from "./_lib/zoned-time.ts";
import { decodeMicrosoftGraphDeltaCursor } from "./microsoft-graph-sync-shared.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { type OutlookCalendarCursor, runOutlookCalendarStep } from "./outlook-calendar-step.ts";
import {
  decodeFolderCursor,
  type OutlookFolderCursor,
  runExtraFolderStep,
  runInboxStep,
} from "./outlook-mail-step.ts";
import {
  decodeOwnAddressCursor,
  type OwnAddressCursor,
  runOwnAddressStep,
} from "./outlook-own-address.ts";
import { asRecord, numberField } from "./unknown-record.ts";

const SERVICE_ID = "outlook";
// Bumped from "nimbus-outl1:" so every stored delta link is invalidated ONCE
// on upgrade. A stored @odata.deltaLink encodes the projection of the query
// that minted it, so an install following a pre-$select link would keep
// receiving body-less responses for EVERY message, including brand-new ones —
// the feature would be off, not merely incomplete. decodeMicrosoftGraphDeltaCursor
// returns undefined on a prefix mismatch and the sync does
// `nextUrl = dec?.nextUrl ?? null`, so an undecodable cursor falls through to
// the INITIAL request URL, which is where $select lives. One fresh delta, no
// new machinery, no error path.
// Bumped again, "nimbus-outl2:" -> "nimbus-outl3:", when `isRead` joined the
// projection (Phase 10 MB1), for the same reason: an outl2 delta link would never
// return it. The mailbox re-lists ONCE.
// Bumped a third time, "nimbus-outl3:" -> "nimbus-outl4:", when the cursor became TWO streams
// (Phase 10 MB2b: `{ v: 2, mail, calendar }`). This bump invalidates nothing: `nimbus-outl3:` is
// still DECODED, as a mail-only cursor (its `nextUrl` becomes `mail.nextUrl`, calendar absent), so
// the mailbox is not re-listed a third time. outl1/outl2 still fall to the initial URL.
// `sent`, `archive` and `me` (2026-12-30) are optional halves of the same cursor, with no new prefix:
// a cursor without them starts those streams and keeps the inbox and the calendar where they are.
const CURSOR_PREFIX = "nimbus-outl4:";
const CURSOR_PREFIX_V3 = "nimbus-outl3:";

export type { OutlookCalendarCursor } from "./outlook-calendar-step.ts";

export type OutlookSyncCursorV2 = {
  readonly v: 2;
  readonly mail: { readonly nextUrl: string | null };
  readonly calendar?: OutlookCalendarCursor;
  readonly sent?: OutlookFolderCursor;
  readonly archive?: OutlookFolderCursor;
  readonly me?: OwnAddressCursor;
};

export function encodeOutlookSyncCursor(c: OutlookSyncCursorV2): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function decodeCalendarHalf(v: unknown): OutlookCalendarCursor | undefined {
  const rec = asRecord(v);
  if (rec === undefined) return undefined;
  const windowStart = numberField(rec, "windowStart");
  const nextUrl = rec["nextUrl"];
  if (windowStart === undefined || (nextUrl !== null && typeof nextUrl !== "string")) {
    return undefined;
  }
  const checkedAt = numberField(rec, "checkedAt");
  const retryAt = numberField(rec, "retryAt");
  return {
    nextUrl,
    windowStart,
    ...(rec["draining"] === true ? { draining: true } : {}),
    ...(checkedAt === undefined ? {} : { checkedAt }),
    ...(retryAt === undefined ? {} : { retryAt }),
  };
}

/**
 * `nimbus-outl4:` is read as written; `nimbus-outl3:` is read as a mail-only cursor (so mail is not
 * reset); anything else (outl1, outl2, junk, a malformed mail half) is `undefined` and both streams
 * start fresh. A malformed half of another stream is dropped on its own: that stream restarts, the inbox is kept.
 */
export function decodeOutlookSyncCursor(raw: string): OutlookSyncCursorV2 | undefined {
  const r = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  if (r !== null) {
    const mail = asRecord(r["mail"]);
    const nextUrl = mail === undefined ? undefined : mail["nextUrl"];
    if (r["v"] !== 2 || mail === undefined || (nextUrl !== null && typeof nextUrl !== "string")) {
      return undefined;
    }
    const calendar = decodeCalendarHalf(r["calendar"]);
    const sent = decodeFolderCursor(r["sent"]);
    const archive = decodeFolderCursor(r["archive"]);
    const me = decodeOwnAddressCursor(r["me"]);
    return {
      v: 2,
      mail: { nextUrl },
      ...(calendar === undefined ? {} : { calendar }),
      ...(sent === undefined ? {} : { sent }),
      ...(archive === undefined ? {} : { archive }),
      ...(me === undefined ? {} : { me }),
    };
  }
  const legacy = decodeMicrosoftGraphDeltaCursor(raw, CURSOR_PREFIX_V3);
  return legacy === undefined ? undefined : { v: 2, mail: { nextUrl: legacy.nextUrl } };
}

export type OutlookSyncableOptions = {
  ensureMicrosoftMcpRunning: () => Promise<void>;
  /** Test seams; production passes none. */
  readonly now?: () => number;
  readonly zone?: string;
};

export function createOutlookSyncable(options: OutlookSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 5 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureMicrosoftMcpRunning();
      const token = await ctx.accessToken();

      const dec = cursor === null || cursor === "" ? undefined : decodeOutlookSyncCursor(cursor);
      // The mail result is computed FIRST: a calendar failure can never lose it, and a mail error
      // propagates exactly as it did before the calendar existed.
      const now = options.now?.() ?? Date.now();
      const mail = await runInboxStep(ctx, token, dec?.mail.nextUrl ?? null);
      const me = await runOwnAddressStep(ctx, token, dec?.me, now);
      const sent = await runExtraFolderStep(ctx, token, "sent", dec?.sent, now);
      const archive = await runExtraFolderStep(ctx, token, "archive", dec?.archive, now);
      const calendar = await runOutlookCalendarStep(
        ctx,
        token,
        dec?.calendar,
        now,
        options.zone ?? gatewayZone(),
      );
      if (calendar.unresolved > 0) {
        ctx.logger.info(
          { serviceId: SERVICE_ID, calendar_unresolved: calendar.unresolved },
          "Outlook calendar events with a time zone that could not be resolved were indexed without start and end times",
        );
      }

      const steps = [mail, sent, archive, calendar];
      const sum = (of: (step: (typeof steps)[number]) => number): number =>
        steps.reduce((total, step) => total + of(step), 0);
      const failed = [sent.failed, archive.failed].filter((name) => name !== undefined);
      return {
        cursor: encodeOutlookSyncCursor({
          v: 2,
          mail: { nextUrl: mail.nextUrl },
          ...(calendar.half === undefined ? {} : { calendar: calendar.half }),
          ...(sent.half === undefined ? {} : { sent: sent.half }),
          ...(archive.half === undefined ? {} : { archive: archive.half }),
          me,
        }),
        itemsUpserted: sum((step) => step.upserted),
        itemsDeleted: sum((step) => step.deleted),
        hasMore: steps.some((step) => step.hasMore),
        durationMs: Math.round(performance.now() - t0),
        bytesTransferred: sum((step) => step.bytes),
        ...(failed.length === 0
          ? {}
          : { truncated: `Outlook: could not read ${failed.join(" and ")}` }),
      };
    },
  };
}
