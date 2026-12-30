/** A short mark of what a list entry said, stored beside the row to know the same entry again. */

import { createHash } from "node:crypto";

export const markOf = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
