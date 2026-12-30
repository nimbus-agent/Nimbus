/** What an Azure DevOps sync keeps between runs: the projects and the place in each, and the last run's gaps. */

import { pickStringArray } from "../_lib/field-helpers.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";
import { asRecord, extractRecords, numberField, stringField } from "../unknown-record.ts";
import {
  type AdoBuilds,
  type BuildReport,
  buildReport,
  decodeBuilds,
  decodeProjectBuilds,
  freshBuilds,
  type ProjectBuilds,
} from "./build-cursor.ts";
import {
  type AdoPrs,
  decodeProjectPrs,
  decodePrs,
  freshPrs,
  type ProjectPrs,
  type PullRequestReport,
  pullRequestReport,
} from "./pr-cursor.ts";

const CURSOR_PREFIX = "nimbus-ado1:";

/** Why a project's last read gave nothing. */
export type ProjectTrouble = "not_allowed" | "failed";

export type ProjectState = {
  readonly id: string;
  /** As the last project list wrote it, or as the project was found to be called since. */
  name: string;
  /** Where the change stream goes on; without one it begins at a point in time. */
  token?: string | undefined;
  /** When the stream was last read to its end. */
  readAt?: number | undefined;
  /** Read, or tried, in the round that is going on. */
  done: boolean;
  trouble?: ProjectTrouble | undefined;
  readonly prs: ProjectPrs;
  readonly builds: ProjectBuilds;
};

const PARTS = ["tickets", "pull_requests", "builds"] as const;
/** The parts of a run. Each has its own round, and one that fails does not stop the other. */
export type AdoPart = (typeof PARTS)[number];
export const ALL_PARTS: readonly AdoPart[] = PARTS;

/** The tickets Azure DevOps named as assigned to the owner, and when it was asked. */
export type MineAnswer = { readonly ids: readonly string[]; readonly at: number };

/** The question "what is assigned to me", not yet asked of every project. */
export type MineAsking = { readonly at: number; ids: string[]; asked: string[]; capped: boolean };

export type AdoCursor = {
  /** `<user id>@<organization>`: another account's cursor is thrown away. */
  readonly account: string;
  /** When the project list was last read whole. */
  projectsAt: number;
  /** The listed names that list was chosen by, or null for every project. */
  wanted: readonly string[] | null;
  /** Listed names no project has. */
  missing: readonly string[];
  projects: ProjectState[];
  /** How far back a first round reads; null once a round was finished. */
  floor: number | null;
  /** When the owner's tickets are asked for next. */
  mineDueAt: number;
  mine: MineAnswer | null;
  /** One project had as many of them as one question answers. */
  mineCapped: boolean;
  asking: MineAsking | null;
  prs: AdoPrs;
  builds: AdoBuilds;
  /** The parts the last run did not come to the end of; the next one reads only these. */
  unfinished: readonly AdoPart[];
  /** Why `[azure_devops]` was refused, when it was. */
  refused: string | null;
};

/** `buildFloor`: how far back builds are read at first, when not the usual week. */
export function freshCursor(
  account: string,
  floor: number,
  buildFloor: number | null = null,
): AdoCursor {
  return {
    account,
    projectsAt: 0,
    wanted: null,
    missing: [],
    projects: [],
    floor,
    mineDueAt: 0,
    mine: null,
    mineCapped: false,
    asking: null,
    prs: freshPrs(floor),
    builds: freshBuilds(buildFloor),
    unfinished: [],
    refused: null,
  };
}

export function encodeCursor(cursor: AdoCursor): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, cursor);
}

function troubleOf(raw: unknown): ProjectTrouble | undefined {
  return raw === "not_allowed" || raw === "failed" ? raw : undefined;
}

function projectOf(raw: Record<string, unknown>): ProjectState[] {
  const id = stringField(raw, "id") ?? "";
  const name = stringField(raw, "name") ?? "";
  if (id === "" || name === "") return [];
  return [
    {
      id,
      name,
      token: stringField(raw, "token"),
      readAt: numberField(raw, "readAt"),
      done: raw["done"] === true,
      trouble: troubleOf(raw["trouble"]),
      prs: decodeProjectPrs(raw["prs"], troubleOf),
      builds: decodeProjectBuilds(raw["builds"], troubleOf),
    },
  ];
}

function askingOf(raw: unknown): MineAsking | null {
  const asking = asRecord(raw);
  const at = asking === undefined ? undefined : numberField(asking, "at");
  if (asking === undefined || at === undefined) return null;
  return {
    at,
    ids: pickStringArray(asking["ids"]),
    asked: pickStringArray(asking["asked"]),
    capped: asking["capped"] === true,
  };
}

function mineOf(raw: unknown): MineAnswer | null {
  const mine = asRecord(raw);
  const at = mine === undefined ? undefined : numberField(mine, "at");
  return mine === undefined || at === undefined ? null : { at, ids: pickStringArray(mine["ids"]) };
}

/** The stored cursor, or null when there is none to read. The writer is this module alone. */
export function decodeCursor(raw: string | null): AdoCursor | null {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  const account = rec === null ? undefined : stringField(rec, "account");
  if (rec === null || account === undefined) return null;
  const floor = numberField(rec, "floor") ?? null;
  return {
    account,
    projectsAt: numberField(rec, "projectsAt") ?? 0,
    wanted: Array.isArray(rec["wanted"]) ? pickStringArray(rec["wanted"]) : null,
    missing: pickStringArray(rec["missing"]),
    projects: extractRecords(rec, "projects").flatMap(projectOf),
    floor,
    mineDueAt: numberField(rec, "mineDueAt") ?? 0,
    mine: mineOf(rec["mine"]),
    mineCapped: rec["mineCapped"] === true,
    asking: askingOf(rec["asking"]),
    prs: decodePrs(rec["prs"], floor),
    builds: decodeBuilds(rec["builds"]),
    unfinished: PARTS.filter((part) => pickStringArray(rec["unfinished"]).includes(part)),
    refused: stringField(rec, "refused") ?? null,
  };
}

/** What the last run could not read. */
export type AzureDevopsReport = {
  readonly org: string;
  /** The names of all projects it reads. */
  readonly projects: readonly string[];
  readonly missing: readonly string[];
  readonly notAllowed: readonly string[];
  readonly failed: readonly string[];
  /** Not yet read to their end even once. */
  readonly unread: readonly string[];
  readonly mineCapped: boolean;
  readonly refused: string | null;
  readonly prs: PullRequestReport;
  readonly builds: BuildReport;
};

/** Null when nothing was stored yet, or when it cannot be read. */
export function azureDevopsReport(cursor: string | null): AzureDevopsReport | null {
  const state = decodeCursor(cursor);
  if (state === null) return null;
  const inTrouble = (trouble: ProjectTrouble): string[] =>
    state.projects.filter((p) => p.trouble === trouble).map((p) => p.name);
  return {
    org: state.account.slice(state.account.indexOf("@") + 1),
    projects: state.projects.map((p) => p.name),
    missing: state.missing,
    notAllowed: inTrouble("not_allowed"),
    failed: inTrouble("failed"),
    unread: state.projects
      .filter((p) => p.trouble === undefined && p.readAt === undefined)
      .map((p) => p.name),
    mineCapped: state.mineCapped,
    refused: state.refused,
    prs: pullRequestReport(state.prs, state.projects),
    builds: buildReport(state.builds, state.projects),
  };
}
