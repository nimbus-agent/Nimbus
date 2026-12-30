/** What the last run could not read of one part (pull requests, builds), by the names of the projects. */

import type { ProjectTrouble } from "./cursor.ts";

/** What is kept of one part of one project. */
export type PartOfProject = {
  /** Read, or tried, in the round that is going on. */
  done: boolean;
  /** Up to when it was read; missing until it was read to its end once. */
  readAt?: number | undefined;
  trouble?: ProjectTrouble | undefined;
};

export type PartTroubles = {
  readonly notAllowed: readonly string[];
  readonly failed: readonly string[];
  /** Not yet read to their end even once. */
  readonly unread: readonly string[];
};

export type PartReport = PartTroubles & {
  /** The token's rights do not cover this part. */
  readonly refused: boolean;
};

export function troublesOf(
  projects: readonly { readonly name: string; readonly part: PartOfProject }[],
): PartTroubles {
  const named = (which: (part: PartOfProject) => boolean): string[] =>
    projects.filter((p) => which(p.part)).map((p) => p.name);
  return {
    notAllowed: named((p) => p.trouble === "not_allowed"),
    failed: named((p) => p.trouble === "failed"),
    unread: named((p) => p.trouble === undefined && p.readAt === undefined),
  };
}
