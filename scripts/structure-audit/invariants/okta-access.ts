// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are source text that the rule compares, not JS templates.
// D59 (Phase 12 Wave 4, invariant I73): the Okta access review keeps the day of a last sign-in, and changes nothing.
//   `okta-access-writer`: the three tables are written in `okta-access/store.ts` only.
//   `okta-access-reader`: their names appear in the store, `okta-access/read.ts` and the migration only.
//   `okta-access-event`: the sign-in event type is named in `okta-access/answers.ts` only, so no other sync asks for it.
//   `okta-access-request`: Okta is asked through `connectors/okta-read.ts`, which sends no method, so only a GET; and the
//       paths written in `okta-access/` are the three it reads.
//   `okta-access-pure`: the rules, the reader, the watch and the brief reach no network and no connector.
//   `okta-access-erase`: both ways a connector's data goes away call the one erasure function.
// Stated bound: a text scan; a name built at run time evades it. The I73 tests prove the behaviour.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

const G = "packages/gateway/src/";
const HOME = `${G}okta-access/`;
const STORE = `${HOME}store.ts`;
const TABLE_FILES = new Set([STORE, `${HOME}read.ts`, `${G}index/okta-access-v125-sql.ts`]);
const ANSWERS = `${HOME}answers.ts`;
const REQUEST = `${G}connectors/okta-read.ts`;
const PURE = new Set([
  ...["read", "types", "unused", "watch"].map((name) => `${HOME}${name}.ts`),
  `${G}agents/_lib/access-review-okta.ts`,
  `${G}agents/_lib/render/access-review-okta.ts`,
]);
const ERASERS = [`${G}commands/data-delete.ts`, `${G}index/item-store.ts`];
const PATHS = new Set(["/api/v1/apps", "/api/v1/apps/${appId}/users", "/api/v1/logs"]);

const TABLE = /\bokta_access_(?:run|app|assignment)\b/g;
const WRITE =
  /(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|DELETE\s+FROM|UPDATE(?:\s+OR\s+\w+)?|REPLACE\s+INTO)\s+(?:\\?["'`[])?okta_access_(?:run|app|assignment)\b/gi;
const EVENT = /user\.authentication\.sso/g;
const API_PATH = /["'`](\/api\/[^"'`?]*)/g;
const OWN_REQUEST = /\b(?:fetch|connectorFetch)\s*\(|\bmethod\s*:/g;
/** The file that asks: its own two fetches are the way out, and neither may name a method. */
const NAMES_A_METHOD = /(?<![.\w])(?:fetch|connectorFetch)\s*\(|\bmethod\s*:/g;
const REACHES_OUT =
  /["'](?:\.\.\/)+(?:connectors|egress|chatops|federation|share)\/[^"']*["']|\b(?:fetch|connectorFetch|spawnCapture)\s*\(|["'](?:node:)?(?:https?|http2|net|tls|dgram|child_process)["']/g;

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
      snippet: m[1] ?? m[0],
    }));
  const home = path.startsWith(HOME);
  return [
    ...(path === STORE ? [] : found("okta-access-writer", WRITE)),
    ...(TABLE_FILES.has(path) ? [] : found("okta-access-reader", TABLE)),
    ...(path === ANSWERS ? [] : found("okta-access-event", EVENT)),
    ...(home ? found("okta-access-request", API_PATH).filter((v) => !PATHS.has(v.snippet)) : []),
    ...(home ? found("okta-access-request", OWN_REQUEST) : []),
    ...(path === REQUEST ? found("okta-access-request", NAMES_A_METHOD) : []),
    ...(PURE.has(path) ? found("okta-access-pure", REACHES_OUT) : []),
  ];
}

export function checkOktaAccess(files: readonly FileEntry[]): Violation[] {
  const scanned = files.filter((f) => f.relPath.startsWith(G) && !isTest(f.relPath));
  const source = new Map(scanned.map((f) => [f.relPath, stripComments(f.contents)]));
  const silent = ERASERS.filter(
    (file) => !(source.get(file) ?? "").includes("eraseOktaAccessForService("),
  );
  return [
    ...scanned.flatMap(inFile),
    ...silent.map((file) => ({
      rule: "okta-access-erase",
      file,
      line: 1,
      snippet: "eraseOktaAccessForService( is not called",
    })),
  ];
}
