/** Which indexed services hold media, and which of them hold the bytes in a third party's cloud. */

/**
 * Only Google Photos, Google Drive and OneDrive fetch cloud bytes (S2 multimodal PR 3,
 * `multimodal/cloud-bytes.ts`) — every other indexed service's media is local. This is the same
 * distinction `renderGrantPreview`'s "source local" vs "source <service>" line reports.
 */
export const CLOUD_MEDIA_SERVICES: ReadonlySet<string> = new Set([
  "google_photos",
  "google_drive",
  "onedrive",
]);

/**
 * Services/types the explicit-item-id lookup scans, mirroring the gateway's own media-discovery
 * registry (`multimodal/media-source-registry.ts`'s `ITEM_TYPE_MODALITY` + `MIME_KEYED_SERVICES`)
 * as closely as the CLI-exposed `index.queryItems` filters allow. Scoping the scan to these
 * services/types -- rather than the previous unfiltered whole-index scan -- is what keeps
 * ordinary unrelated activity (Slack messages, emails, PRs) from evicting the target item out of
 * the scan window before it can be matched.
 *
 * `index.queryItems` has no mime filter (only a plain `type IN (...)`), so `google_drive` and
 * `onedrive` -- which index every file as the generic `type: "file"` and carry their real modality
 * only in a mime field the exposed read surface cannot filter on -- still admit non-media files
 * from those two services into the scan. That is the limit of what this EXPOSED read surface can
 * express without a gateway change, which this task does not make. It is not a correctness gap:
 * an item that STILL falls outside the (now much smaller) window is caught by the unresolved-id
 * refusal below, which is what actually prevents a misreported source rather than this narrowing
 * alone.
 */
export const MEDIA_LOOKUP_SERVICES: readonly string[] = ["filesystem", ...CLOUD_MEDIA_SERVICES];
export const MEDIA_LOOKUP_TYPES: readonly string[] = ["media_av", "media_image", "photo", "file"];
