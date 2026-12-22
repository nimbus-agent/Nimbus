/**
 * How an approval shows a package it has a verified manifest for: who signs it, and what it may
 * reach. The install and update approvals must show the same thing.
 */

import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import type { PlannedPackage } from "../install-plan-text.ts";
import { keyChangeNote } from "../trust/publisher-key-decision.ts";
import { publisherBadgeText } from "../trust/verified-publisher.ts";
import type { VerifiedDependency } from "./registry-dependency-fetcher.ts";

/** Fingerprints only, never a `*Key`-named field (the consent display redacts those). */
export function verifiedPublisherFields(
  verified: VerifiedDependency,
): Pick<
  PlannedPackage,
  "publisher" | "publisherBadge" | "publisherChange" | "publisherChangeNote" | "permissions"
> {
  const pc = verified.publisherChange;
  return {
    publisher:
      verified.manifest.publisher === undefined
        ? null
        : {
            id: verified.manifest.publisher.id,
            fingerprint: publisherKeyFingerprint(verified.publisherKey),
          },
    ...(verified.verifiedPublisher === null
      ? {}
      : { publisherBadge: publisherBadgeText(verified.verifiedPublisher) }),
    ...(pc === null
      ? {}
      : {
          publisherChange: { ...pc.change, via: pc.via },
          publisherChangeNote: keyChangeNote(pc.change, pc.via),
        }),
    permissions: verified.manifest.permissions,
  };
}
