/** What the sync keeps between runs about pull requests: the open ones of each project, and the place in a reading. */

import { asRecord, numberField } from "../unknown-record.ts";
import type { ProjectTrouble } from "./cursor.ts";

const STEPS = ["active", "completed", "abandoned", "missing"] as const;
export type PrStep = (typeof STEPS)[number];

/** Where the reading of one project stopped. */
export type PrPlaceMark = {
  step: PrStep;
  /** How many entries of the step's list were read. */
  skip: number;
  /** Closed ones are asked for between these two; the end is set once the open ones were read. */
  readonly from: number;
  to?: number | undefined;
  /** The open ones this reading found. */
  seenOpen: number[];
  /** The ones known to be open that no list of this reading has named yet. */
  missing: number[];
};

export type ProjectPrs = {
  /** Read, or tried, in the round that is going on. */
  done: boolean;
  /** Up to when the closed ones were read. */
  readAt?: number | undefined;
  trouble?: ProjectTrouble | undefined;
  open: number[];
  place?: PrPlaceMark | undefined;
};

export type AdoPrs = {
  /** How far back a first round reads; null once a round was finished. */
  floor: number | null;
  /** The token may not read code. */
  refused: boolean;
  /** Open ones found in this round, over all projects. */
  openCount: number;
  /** This round has found as many as are read. */
  openFull: boolean;
  /** There are more than are read. Said until a whole round found fewer. */
  openCapped: boolean;
};

export const freshProjectPrs = (): ProjectPrs => ({ done: false, open: [] });

export const freshPrs = (floor: number | null): AdoPrs => ({
  floor,
  refused: false,
  openCount: 0,
  openFull: false,
  openCapped: false,
});

/** Leaves a reading unfinished: what it found open must not be forgotten, and the next one begins at the start. */
export function giveUpPlace(prs: ProjectPrs): void {
  if (prs.place === undefined) return;
  prs.open = [...new Set([...prs.open, ...prs.place.seenOpen])];
  prs.place = undefined;
}

const isNumber = (value: unknown): value is number => Number.isSafeInteger(value);

const numbersOf = (raw: unknown): number[] => (Array.isArray(raw) ? raw.filter(isNumber) : []);

function placeOf(raw: unknown): PrPlaceMark | undefined {
  const mark = asRecord(raw) ?? {};
  const step = STEPS.find((name) => name === mark["step"]);
  const from = numberField(mark, "from");
  if (step === undefined || from === undefined) return undefined;
  return {
    step,
    from,
    skip: numberField(mark, "skip") ?? 0,
    to: numberField(mark, "to"),
    seenOpen: numbersOf(mark["seenOpen"]),
    missing: numbersOf(mark["missing"]),
  };
}

/** A cursor from before pull requests were read has none of this, and reads as "nothing read yet". */
export function decodeProjectPrs(
  raw: unknown,
  troubleOf: (raw: unknown) => ProjectTrouble | undefined,
): ProjectPrs {
  const prs = asRecord(raw) ?? {};
  return {
    done: prs["done"] === true,
    readAt: numberField(prs, "readAt"),
    trouble: troubleOf(prs["trouble"]),
    open: numbersOf(prs["open"]),
    place: placeOf(prs["place"]),
  };
}

/** `ticketFloor`: how far back the round reads that a cursor from before pull requests were read is in. */
export function decodePrs(raw: unknown, ticketFloor: number | null): AdoPrs {
  const prs = asRecord(raw) ?? {};
  return {
    floor: numberField(prs, "floor") ?? (asRecord(raw) === undefined ? ticketFloor : null),
    refused: prs["refused"] === true,
    openCount: numberField(prs, "openCount") ?? 0,
    openFull: prs["openFull"] === true,
    openCapped: prs["openCapped"] === true,
  };
}

/** What the last run could not read of the pull requests. */
export type PullRequestReport = {
  readonly refused: boolean;
  readonly openCapped: boolean;
  readonly notAllowed: readonly string[];
  readonly failed: readonly string[];
  /** Not yet read to their end even once. */
  readonly unread: readonly string[];
};

export function pullRequestReport(
  prs: AdoPrs,
  projects: readonly { readonly name: string; readonly prs: ProjectPrs }[],
): PullRequestReport {
  const named = (which: (prs: ProjectPrs) => boolean): string[] =>
    projects.filter((p) => which(p.prs)).map((p) => p.name);
  return {
    refused: prs.refused,
    openCapped: prs.openCapped,
    notAllowed: named((p) => p.trouble === "not_allowed"),
    failed: named((p) => p.trouble === "failed"),
    unread: named((p) => p.trouble === undefined && p.readAt === undefined),
  };
}
