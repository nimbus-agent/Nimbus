// The service id and the row-time rule that the GitHub sync modules share.

import type { ValidGithubBase } from "../github-api-base.ts";
import { stringField } from "../unknown-record.ts";

export const SERVICE_ID = "github";

/** The resolved, VALID base of one sync/fetchOne call (the `ok: false` arm never reaches a request). */
export type GithubBase = ValidGithubBase;

export function modifiedMsFromGithubTimestamps(
  record: Record<string, unknown>,
  fallbackMs: number,
): number {
  const updatedRaw = stringField(record, "updated_at");
  if (updatedRaw !== undefined) {
    const t = Date.parse(updatedRaw);
    if (Number.isFinite(t)) {
      return t;
    }
  }
  const createdRaw = stringField(record, "created_at");
  if (createdRaw !== undefined) {
    const t = Date.parse(createdRaw);
    if (Number.isFinite(t)) {
      return t;
    }
  }
  return fallbackMs;
}
