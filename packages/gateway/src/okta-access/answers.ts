/** Turns Okta's answers into what is stored. Pure; what cannot be read is an error or a gap, never a guess. */
import { asRecord, nonEmptyStringField } from "../connectors/unknown-record.ts";
import { DAY_MS, JUDGED_MODES, type OktaApp, type OktaAssignment, type OktaUse } from "./types.ts";

/** The one kind of event that is asked for (I73). */
export const OKTA_USE_FILTER = 'eventType eq "user.authentication.sso"';
const MAX_TEXT = 512;
/** Also what may stand in a path. */
const ID = /^[A-Za-z0-9]{1,64}$/;

const text = (from: Record<string, unknown> | undefined, key: string): string | null =>
  from === undefined ? null : (nonEmptyStringField(from, key)?.slice(0, MAX_TEXT) ?? null);

function idOf(from: Record<string, unknown> | undefined, what: string): string {
  const id = text(from, "id");
  if (id === null || !ID.test(id)) throw new Error(`okta: ${what} has an id that cannot be read`);
  return id;
}

/** The applications that are judged, and how many are not. */
export function appsOf(rows: readonly unknown[]): { judged: OktaApp[]; others: number } {
  const judged = rows.flatMap((row): OktaApp[] => {
    const app = asRecord(row);
    const appId = idOf(app, "an application");
    const mode = text(app, "signOnMode");
    if (mode === null || !JUDGED_MODES.has(mode)) return [];
    return [{ appId, mode, label: text(app, "label") ?? appId }];
  });
  return { judged, others: rows.length - judged.length };
}

export function assignmentOf(row: unknown): OktaAssignment {
  const person = asRecord(row);
  const userId = idOf(person, "an assignment");
  const scope = text(person, "scope");
  const created = Date.parse(text(person, "created") ?? "");
  return {
    userId,
    userName: text(asRecord(person?.["credentials"]), "userName"),
    scope: scope === "USER" || scope === "GROUP" ? scope : null,
    status: text(person, "status"),
    createdAt: Number.isNaN(created) ? null : created,
  };
}

/** Null: a sign-in that does not say to what, by whom or when. */
export function useOf(raw: unknown, now: number): OktaUse | null {
  const event = asRecord(raw);
  const userId = text(asRecord(event?.["actor"]), "id");
  const targets: readonly unknown[] = Array.isArray(event?.["target"]) ? event["target"] : [];
  const app = targets.map(asRecord).find((t) => text(t, "type") === "AppInstance");
  const appId = text(app, "id");
  const at = Date.parse(text(event, "published") ?? "");
  if (userId === null || appId === null || Number.isNaN(at)) return null;
  return { appId, userId, day: Math.floor(Math.min(at, now) / DAY_MS) };
}
