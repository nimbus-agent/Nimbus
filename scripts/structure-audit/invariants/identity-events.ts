// D59 (Phase 12 Wave 3, invariant I73): Okta's events are about colleagues, and stay in one table with few doors.
//   `identity-event-table`: the table's name is written in its store and its migrations only.
//   `identity-event-door`: the store is imported by the Okta sync, its registration, the hourly deletion, the two erasers and
//   the two files of the security incident brief only.
//   `identity-event-erase`: both ways a connector's data goes away call the one erasure function.
//   `identity-event-item`: the Okta sync and its mapping put nothing in the index of items.
// Stated bound: a text scan; a table name built at run time evades it. The I73 tests prove the behaviour.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

const G = "packages/gateway/src/";
const STORE = `${G}identity-events/store.ts`;
const TABLE_FILES = new Set([
  STORE,
  `${G}index/identity-event-v124-sql.ts`,
  `${G}index/okta-access-v125-sql.ts`,
  `${G}index/migrations/column-steps.ts`,
]);
const ERASERS = [`${G}commands/data-delete.ts`, `${G}index/item-store.ts`];
const DOORS = new Set([
  ...ERASERS,
  `${G}agents/_lib/security-incident-ref.ts`,
  `${G}agents/_lib/security-incident-queries.ts`,
  `${G}connectors/okta-sync.ts`,
  `${G}platform/assemble-sync-registrations-security.ts`,
  `${G}platform/assemble/index-retention-sidecars.ts`,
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
  const source = new Map(scanned.map((f) => [f.relPath, stripComments(f.contents)]));
  const silent = ERASERS.filter(
    (file) => !(source.get(file) ?? "").includes("eraseIdentityEventsForService("),
  );
  return [
    ...scanned.flatMap(inFile),
    ...silent.map((file) => ({
      rule: "identity-event-erase",
      file,
      line: 1,
      snippet: "eraseIdentityEventsForService( is not called",
    })),
  ];
}
