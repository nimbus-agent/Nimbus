/** What an approval says about an extension's publisher: the badge and the gateway's notes. */

import type { ReactNode } from "react";
import { readStringField } from "../payload-read";

/** What the gateway says about the publisher (R6), when it says anything. */
export interface PublisherBadge {
  verified: boolean;
  text: string;
}

/**
 * The verified-publisher badge, from `verifiedPublisher` (rendered here) or, failing a well-formed
 * one, the gateway's own `publisherBadge` sentence. Neither present (an older gateway, a downgrade):
 * no badge line at all, rather than a claim the gateway did not make.
 */
export function readPublisherBadge(details: Record<string, unknown>): PublisherBadge | undefined {
  const v = details["verifiedPublisher"];
  if (v !== null && typeof v === "object") {
    const rec = v as Record<string, unknown>;
    const github = rec["github"];
    const at = rec["verifiedAt"];
    if (typeof github === "string" && typeof at === "string") {
      return {
        verified: true,
        text: `Verified publisher: @${github} (verified ${at.slice(0, 10)})`,
      };
    }
  }
  const sentence = readStringField(details, "publisherBadge");
  if (sentence !== undefined) return { verified: false, text: "Unverified publisher" };
  return v === null ? { verified: false, text: "Unverified publisher" } : undefined;
}

/** Owner-relevant notes the gateway attaches to a prompt; each is shown as its own line. */
export const NOTE_FIELDS: readonly string[] = [
  "publisherChangeNote",
  "runGrantNote",
  "trustFeedNote",
  "provenanceNote",
];

export function readNotes(details: Record<string, unknown>): string[] {
  return NOTE_FIELDS.map((k) => readStringField(details, k)).filter(
    (n): n is string => n !== undefined && n !== "",
  );
}

export function BadgeAndNotes({
  badge,
  notes,
}: {
  readonly badge: PublisherBadge | undefined;
  readonly notes: readonly string[];
}): ReactNode {
  return (
    <>
      {badge !== undefined && (
        <p
          data-testid="publisher-badge"
          className={`text-sm ${badge.verified ? "text-[var(--color-ok)]" : "text-[var(--color-fg-muted)]"}`}
        >
          {badge.text}
        </p>
      )}
      {notes.map((n) => (
        <p key={n} className="text-sm">
          {n}
        </p>
      ))}
    </>
  );
}
