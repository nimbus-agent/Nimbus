// Texts and ids from AWS's security services. Whoever caused a finding also chose the names in it: each text is made one
// line, and an access key id in it is cut to its last four. Pure.

import { oneLine } from "../../util/one-line.ts";

const KEY_ID = /(?:AKIA|ASIA)[A-Z0-9]{16}/g;

/** Invisible characters go first, for they could stand inside a key; the cut comes last, for it could halve one. */
export function awsText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const masked = oneLine(v, Number.POSITIVE_INFINITY).replace(
    KEY_ID,
    (key) => `****${key.slice(-4)}`,
  );
  return masked === "" ? null : oneLine(masked, max);
}

export function awsAccountId(v: unknown): string | null {
  return typeof v === "string" && /^\d{12}$/.test(v) ? v : null;
}
