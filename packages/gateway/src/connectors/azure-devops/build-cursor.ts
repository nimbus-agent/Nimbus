/** What the sync keeps between runs about builds. Which of them are unfinished is not kept here: the index knows it. */

import { asRecord, numberField } from "../unknown-record.ts";
import type { ProjectTrouble } from "./cursor.ts";
import { type PartOfProject, type PartReport, troublesOf } from "./part-report.ts";
import { numbersOf } from "./pr-cursor.ts";

const STEPS = ["finished", "running", "unfinished"] as const;
export type BuildStep = (typeof STEPS)[number];

/** Where the reading of one project stopped. */
export type BuildPlaceMark = {
  step: BuildStep;
  /** Finished ones are asked for from here on. */
  readonly from: number;
  /** The mark of the next page of finished ones. */
  token?: string | undefined;
  /** The newest finish time seen, by Azure's clock. */
  latest?: number | undefined;
  /** The unfinished ones this reading has already asked about. */
  seen: number[];
  /** Questions by number asked in this reading. */
  questions: number;
};

/** `readAt` is the newest finish time that was read, by Azure's clock: this computer's may run ahead and skip builds. */
export type ProjectBuilds = PartOfProject & { place?: BuildPlaceMark | undefined };

export type AdoBuilds = {
  /** How far back a first round reads; null when nothing else was asked for, or once every project was read. */
  floor: number | null;
  /** The token may not read builds. */
  refused: boolean;
  /** In this round a project had more running ones than are read. */
  runningFull: boolean;
  /** The same, said until a whole round found fewer. */
  runningCapped: boolean;
};

export const freshProjectBuilds = (): ProjectBuilds => ({ done: false });

export const freshBuilds = (floor: number | null): AdoBuilds => ({
  floor,
  refused: false,
  runningFull: false,
  runningCapped: false,
});

function placeOf(raw: unknown): BuildPlaceMark | undefined {
  const mark = asRecord(raw) ?? {};
  const step = STEPS.find((name) => name === mark["step"]);
  const from = numberField(mark, "from");
  if (step === undefined || from === undefined) return undefined;
  return {
    step,
    from,
    token: typeof mark["token"] === "string" ? mark["token"] : undefined,
    latest: numberField(mark, "latest"),
    seen: numbersOf(mark["seen"]),
    questions: numberField(mark, "questions") ?? 0,
  };
}

/** A cursor from before builds were read has none of this, and reads as "nothing read yet". */
export function decodeProjectBuilds(
  raw: unknown,
  troubleOf: (raw: unknown) => ProjectTrouble | undefined,
): ProjectBuilds {
  const builds = asRecord(raw) ?? {};
  return {
    done: builds["done"] === true,
    readAt: numberField(builds, "readAt"),
    trouble: troubleOf(builds["trouble"]),
    place: placeOf(builds["place"]),
  };
}

export function decodeBuilds(raw: unknown): AdoBuilds {
  const builds = asRecord(raw) ?? {};
  return {
    floor: numberField(builds, "floor") ?? null,
    refused: builds["refused"] === true,
    runningFull: builds["runningFull"] === true,
    runningCapped: builds["runningCapped"] === true,
  };
}

/** What the last run could not read of the builds. */
export type BuildReport = PartReport & { readonly runningCapped: boolean };

export function buildReport(
  builds: AdoBuilds,
  projects: readonly { readonly name: string; readonly builds: ProjectBuilds }[],
): BuildReport {
  return {
    refused: builds.refused,
    runningCapped: builds.runningCapped,
    ...troublesOf(projects.map((p) => ({ name: p.name, part: p.builds }))),
  };
}
