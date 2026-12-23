// Which repositories the last Trivy pass read whole, kept in the scheduler's cursor. A repository whose scan failed keeps
// its older findings, so the findings alone cannot say that it was read; `nimbus posture` asks here.

import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";
import { asRecord } from "../unknown-record.ts";

const CURSOR_PREFIX = "nimbus-trivy1:";

export type TrivyRepoRead = {
  /** The repository's URN, or `trivy:<path>` (the finding's `project_ref`) for one with no forge remote. */
  readonly name: string;
  /** Its report was read, was not cut and had no malformed entry. */
  readonly whole: boolean;
};

export function encodeTrivyRepoReads(reads: readonly TrivyRepoRead[]): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { repos: reads });
}

/** The repositories of the last pass; none when no pass recorded them. */
export function decodeTrivyRepoReads(cursor: string | null): TrivyRepoRead[] {
  const repos = decodeNimbusJsonCursorObject(cursor, CURSOR_PREFIX)?.["repos"];
  if (!Array.isArray(repos)) return [];
  return repos.flatMap((raw) => {
    const entry = asRecord(raw) ?? {};
    const name = entry["name"];
    return typeof name === "string" ? [{ name, whole: entry["whole"] === true }] : [];
  });
}
