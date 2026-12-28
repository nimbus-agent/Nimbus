/** What the owner reads before media leaves the machine, and the list of grants already given. */

import { formatBytes } from "../../lib/format-bytes.ts";
import { CLOUD_MEDIA_SERVICES } from "./services.ts";

export interface GrantPreviewItem {
  readonly itemId: string;
  readonly title: string;
  readonly sizeBytes: number | null;
  readonly modifiedAt: number;
  readonly service: string;
  readonly alreadyGranted: boolean;
}

/** Mirrors one entry of the gateway's `media.grants.list` response (`MediaGrantWithTitle`). */
export interface GrantListEntry {
  readonly itemId: string;
  readonly title: string | null;
  readonly modelVendor: string;
  readonly grantedAt: number;
}

function sourceLabel(service: string): string {
  return CLOUD_MEDIA_SERVICES.has(service) ? service : "local";
}

/**
 * The enumerated, dual-ended consent preview (spec § 18.5/§ 19.6): every artifact by title (never
 * just a count), naming BOTH ends of the transfer (`source <service|local> · destination
 * <vendor>`), and separating newly-matched from already-granted so the count never silently folds
 * in a row this run did not write.
 */
export function renderGrantPreview(p: {
  readonly items: readonly GrantPreviewItem[];
  readonly vendor: string;
}): string {
  const lines: string[] = p.items.map((item) => {
    const size = item.sizeBytes === null ? "size unknown" : formatBytes(item.sizeBytes);
    const status = item.alreadyGranted ? "already granted" : "new";
    return (
      `  ${item.title} (${size}) — source ${sourceLabel(item.service)} · ` +
      `destination ${p.vendor} [${status}]`
    );
  });
  const alreadyGranted = p.items.filter((i) => i.alreadyGranted).length;
  const newCount = p.items.length - alreadyGranted;
  lines.push(
    `${p.items.length} artifact${p.items.length === 1 ? "" : "s"}: ${newCount} new, ` +
      `${alreadyGranted} already granted`,
  );
  return lines.join("\n");
}

/**
 * The confirmation prompt's question line: the destination vendor sits on the SAME line as the
 * question, so a user who scrolled past a 20-line enumeration still sees where the bytes go
 * before typing `y` (spec § 18.5).
 */
export function confirmationPrompt(count: number, vendor: string): string {
  return (
    `Send ${count} artifact${count === 1 ? "" : "s"} to ${vendor}? ` +
    "This cannot be undone for bytes already sent. [y/N] "
  );
}

export function renderGrantList(grants: readonly GrantListEntry[]): string {
  if (grants.length === 0) {
    return "No active grants.";
  }
  return grants
    .map((g) => {
      const title = g.title ?? "(item no longer indexed)";
      // A NaN/out-of-range `grantedAt` on one malformed persisted row must not make the whole
      // list throw -- `nimbus media grants list` is the only surface a user has to see (and then
      // revoke) an existing grant, so it must stay usable even against a bad row.
      const grantedTime = new Date(g.grantedAt);
      const grantedAt = Number.isFinite(grantedTime.getTime())
        ? grantedTime.toISOString()
        : `unknown (${String(g.grantedAt)})`;
      return `  ${title} — ${g.modelVendor} (granted ${grantedAt}, item ${g.itemId})`;
    })
    .join("\n");
}
