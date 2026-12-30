// D61 (Phase 12, invariant I75): the record of a security threat is read through one file only.
//   `incident-record-read`: only the files below name the tables of incident records. Everything else reads
//     `OUTAGE_RECORDS` (incident/outage-records.ts), which leaves threats out.
//   `threat-record-door`: only the owner's doors import `incident/owner-records.ts`, which knows them.
// Stated bound: a text scan; a name put together at run time evades it. The I75 test proves the behaviour.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

const G = "packages/gateway/src/";
/** The writer, the two views of the rows, the engines' own selections (always of one named source), the DDL. */
const NAMES_THE_TABLE: ReadonlySet<string> = new Set(
  [
    "incident/incident-store.ts",
    "incident/outage-records.ts",
    "incident/owner-records.ts",
    "incident/incident-selection.ts",
    "incident/threat-selection.ts",
    "index/incident-record-v100-sql.ts",
  ].map((f) => G + f),
);
/** Asks whether one version of a record it has already found exists. */
const NAMES_THE_VERSIONS = `${G}incident-update/scribe.ts`;
/** Each serves the owner's command line and desktop app alone, or checks the connection's kind first. */
const OWNER_DOORS: ReadonlySet<string> = new Set(
  [
    "incident/threat-related.ts",
    "ipc/incident-rpc/list.ts",
    "ipc/incident-rpc/record.ts",
    "ipc/incident-rpc-params.ts",
    "agents/_lib/security-incident-ref.ts",
    "agents/_lib/security-incident-queries.ts",
  ].map((f) => G + f),
);

const isTest = (path: string): boolean => /\.test\.ts$|\/(?:testing|__fixtures__)\//.test(path);

function inFile({ relPath: path, contents }: FileEntry): Violation[] {
  const code = stripComments(contents);
  const found = (rule: string, pattern: RegExp): Violation[] =>
    [...code.matchAll(pattern)].map((m) => ({
      rule,
      file: path,
      line: code.slice(0, m.index).split("\n").length,
      snippet: m[0],
    }));
  const table =
    path === NAMES_THE_VERSIONS ? /\bincident_record\b/g : /\bincident_record(?:_version)?\b/g;
  return [
    ...(NAMES_THE_TABLE.has(path) ? [] : found("incident-record-read", table)),
    ...(OWNER_DOORS.has(path)
      ? []
      : found("threat-record-door", /["'`][^"'`]*\/owner-records\.ts["'`]/g)),
  ];
}

export function checkThreatRecords(files: readonly FileEntry[]): Violation[] {
  return files.filter((f) => f.relPath.startsWith(G) && !isTest(f.relPath)).flatMap(inFile);
}
