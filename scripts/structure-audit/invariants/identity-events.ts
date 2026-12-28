// D59 (Phase 12 Wave 3, invariant I73): Okta's events are about colleagues, and stay in one table with few doors.
//   `identity-event-table`: the table's name is written in its store and its migration only.
//   `identity-event-door`: the store is imported by the Okta sync, its registration, the eraser and the
//   two files of the security incident brief only.
//   `identity-event-erase`: deleting a service's items, which both owner erasures do (rule `service-erasure`), erases them.
//   `identity-event-item`: the Okta sync and its mapping put nothing in the index of items.
// Stated bound: a text scan; a table name built at run time evades it. The I73 tests prove the behaviour.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

const G = "packages/gateway/src/";
const STORE = `${G}identity-events/store.ts`;
const TABLE_FILES = new Set([STORE, `${G}index/identity-event-v124-sql.ts`]);
const ERASER = `${G}index/item-store.ts`;
const DOORS = new Set([
  ERASER,
  `${G}agents/_lib/security-incident-ref.ts`,
  `${G}agents/_lib/security-incident-queries.ts`,
  `${G}connectors/okta-sync.ts`,
  `${G}platform/assemble-sync-registrations-security.ts`,
]);
const OKTA = /^packages\/gateway\/src\/connectors\/okta-[\w-]+\.ts$/;

const isTest = (path: string): boolean =>
  /\.(?:test|test-helpers)\.ts$/.test(path) || path.includes("/testing/");

function inFile(file: FileEntry): Violation[] {
  const path = file.relPath;
  const code = stripComments(file.contents);
  const found = (rule: string, pattern: RegExp): Violation[] =>
    [...code.matchAll(pattern)].map((m) => ({
      rule,
      file: path,
      line: code.slice(0, m.index).split("\n").length,
      snippet: m[0],
    }));
  return [
    ...(TABLE_FILES.has(path) ? [] : found("identity-event-table", /\bidentity_event\b/g)),
    ...(DOORS.has(path) ? [] : found("identity-event-door", /["'][^"'\n]*identity-events\/store/g)),
    ...(OKTA.test(path) ? found("identity-event-item", /\bupsert(?:Item|Mapped)\b/g) : []),
  ];
}

export function checkIdentityEvents(files: readonly FileEntry[]): Violation[] {
  const scanned = files.filter((f) => f.relPath.startsWith(G) && !isTest(f.relPath));
  const eraser = scanned.find((f) => f.relPath === ERASER);
  const found = scanned.flatMap(inFile);
  if (!stripComments(eraser?.contents ?? "").includes("eraseIdentityEventsForService(")) {
    const snippet = "eraseIdentityEventsForService( is not called";
    found.push({ rule: "identity-event-erase", file: ERASER, line: 1, snippet });
  }
  return found;
}
