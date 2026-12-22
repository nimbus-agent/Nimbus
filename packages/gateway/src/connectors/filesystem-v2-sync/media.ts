// The media files under a root, walked and indexed by their file metadata.

import { type Dirent, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  MEDIA_EXTENSIONS,
  mediaExtensionModality,
} from "../../multimodal/media-source-registry.ts";
import type { MediaModality } from "../../multimodal/media-types.ts";
import type { SyncContext } from "../../sync/types.ts";
import { isExcluded, readDirectoryDirentsOrUndefined } from "../filesystem-v2-code-files.ts";

// Declared here too: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "filesystem";

export interface FoundMediaFile {
  readonly path: string;
  readonly modality: MediaModality;
}

/**
 * `sourceMime` on a derived understanding item comes from here.
 *
 * Returns null rather than `application/octet-stream` for an unknown extension: a wrong MIME is
 * worse than an absent one, because a reader cannot tell a guess from a fact.
 */
const MEDIA_MIME_TYPES: ReadonlyMap<string, string> = new Map([
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".m4v", "video/x-m4v"],
  [".webm", "video/webm"],
  [".mkv", "video/x-matroska"],
  [".mp3", "audio/mpeg"],
  [".m4a", "audio/mp4"],
  [".wav", "audio/wav"],
  [".flac", "audio/flac"],
  [".ogg", "audio/ogg"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".bmp", "image/bmp"],
  [".tiff", "image/tiff"],
]);

export function mimeTypeForMediaExtension(ext: string): string | null {
  return MEDIA_MIME_TYPES.get(ext.toLowerCase()) ?? null;
}

/**
 * Media files under a root, capped and exclude-aware.
 *
 * Separate from the code walk because the two answer different questions: the code walk indexes
 * SYMBOLS inside a file, this indexes the file ITSELF as an artifact whose body arrives later from
 * the understanding pass. `maxFiles` is load-bearing — a root pointed at a photo library is
 * otherwise unbounded (spec § 12.4).
 *
 * Exclusion applies BOTH checks the code walk applies, so the two stay one behaviour.
 */
export function collectMediaFiles(
  root: string,
  exclude: readonly string[],
  maxFiles: number,
): FoundMediaFile[] {
  const found: FoundMediaFile[] = [];
  walkMediaFilesRecursive(root, exclude, maxFiles, found, root, 0);
  return found;
}

/**
 * What the walk should do with ONE directory entry. A closed union rather than a bare
 * `FoundMediaFile | undefined`, because "descend into it" and "ignore it" are different answers
 * and collapsing them is how a directory silently stops being traversed.
 */
type MediaWalkStep =
  | { readonly kind: "ignore" }
  | { readonly kind: "descend"; readonly dir: string }
  | { readonly kind: "media"; readonly file: FoundMediaFile };

const IGNORE_ENTRY: MediaWalkStep = { kind: "ignore" };

/**
 * Classify one directory entry, applying BOTH exclusion checks the code walk applies (bare name
 * and root-relative path) so the two walks stay one behaviour.
 *
 * Split out of the recursion so the walk itself carries only the bounds and the descent, and the
 * per-entry rules read as one ordered list rather than as loop-body control flow.
 */
function classifyMediaEntry(
  root: string,
  exclude: readonly string[],
  dir: string,
  ent: Dirent,
): MediaWalkStep {
  const name = String(ent.name);
  if (exclude.includes(name)) return IGNORE_ENTRY;
  const full = join(dir, name);
  if (isExcluded(relative(root, full), exclude)) return IGNORE_ENTRY;
  if (ent.isDirectory()) return { kind: "descend", dir: full };
  if (!ent.isFile()) return IGNORE_ENTRY;
  const dot = name.lastIndexOf(".");
  // Lowercased once: `MEDIA_EXTENSIONS` is a lowercase set and `mediaExtensionModality` folds
  // case itself, so `.MP4` and `.mp4` reach both checks as the same extension.
  const ext = (dot >= 0 ? name.slice(dot) : "").toLowerCase();
  if (!MEDIA_EXTENSIONS.has(ext)) return IGNORE_ENTRY;
  const modality = mediaExtensionModality(ext);
  return modality === undefined ? IGNORE_ENTRY : { kind: "media", file: { path: full, modality } };
}

function walkMediaFilesRecursive(
  root: string,
  exclude: readonly string[],
  maxFiles: number,
  found: FoundMediaFile[],
  dir: string,
  depth: number,
): void {
  if (found.length >= maxFiles || depth > 10) {
    return;
  }
  const entries = readDirectoryDirentsOrUndefined(dir);
  if (entries === undefined) {
    return;
  }
  for (const ent of entries) {
    if (found.length >= maxFiles) {
      return;
    }
    const step = classifyMediaEntry(root, exclude, dir, ent);
    if (step.kind === "descend") {
      walkMediaFilesRecursive(root, exclude, maxFiles, found, step.dir, depth + 1);
    } else if (step.kind === "media") {
      found.push(step.file);
    }
  }
}

/** Cap per root. A home directory full of photos is otherwise unbounded (spec § 12.4). */
export const MEDIA_MAX_FILES_PER_ROOT = 5_000;

/**
 * Indexes each media file under `root` as a BODYLESS item.
 *
 * The body arrives later as a separate derived `nimbus:*_understanding` item (spec § 4) — this row
 * is the artifact's existence and location, and deliberately carries no transcript of its own.
 *
 * Writes through `ctx.upsertItem`, never a raw `Database`: `SyncContext` exposes no handles and
 * static rule D24 enforces that, so a `ctx.db` here fails the structure audit.
 */
export function syncFilesystemMediaForRoot(
  ctx: SyncContext,
  root: string,
  exclude: readonly string[],
  maxFiles: number,
  now: number,
): { upserted: number; bytes: number } {
  const files = collectMediaFiles(root, exclude, maxFiles);
  let upserted = 0;

  for (const file of files) {
    let sizeBytes: number | null = null;
    // Not seeded with `now`: the catch below `continue`s, so nothing downstream can
    // observe a pre-stat value and seeding one only hides a missing assignment.
    let modifiedAt: number;
    try {
      const st = statSync(file.path);
      sizeBytes = st.size;
      modifiedAt = Math.floor(st.mtimeMs);
    } catch {
      // Vanished between walk and stat — simply not indexed this run.
      continue;
    }
    const dot = file.path.lastIndexOf(".");
    const ext = dot >= 0 ? file.path.slice(dot) : "";
    const name = file.path.split(/[\\/]/).pop() ?? file.path;

    ctx.upsertItem({
      service: SERVICE_ID,
      type: file.modality === "av" ? "media_av" : "media_image",
      externalId: file.path,
      title: name.length > 512 ? name.slice(0, 512) : name,
      bodyPreview: "",
      url: null,
      canonicalUrl: null,
      modifiedAt,
      authorId: null,
      metadata: {
        path: file.path,
        sizeBytes,
        mimeType: mimeTypeForMediaExtension(ext),
        mediaKind: file.modality,
      },
      pinned: false,
      syncedAt: now,
    });
    upserted += 1;
  }

  // `bytes` is 0 because no file is READ here — only `stat`ed. Counting file sizes would inflate
  // the connector's reported transfer total with data that never moved.
  return { upserted, bytes: 0 };
}
