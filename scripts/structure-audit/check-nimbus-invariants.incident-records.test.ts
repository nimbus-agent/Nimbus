import { describe, expect, test } from "bun:test";
import {
  assertScanIsMeaningful,
  checkIncidentConfinement,
  checkIncidentLinkMinting,
  checkIncidentRecordConfinement,
  type FileEntry,
  RULE_ANCHORS,
} from "./check-nimbus-invariants.ts";
import { iterateSourceFiles } from "./lib.ts";

describe("D46(a) - incident assembly is inert (Phase 10 IC3, I57 (a))", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const ASSEMBLE = `${SRC}incident/assemble.ts`;
  const RENDER = `${SRC}agents/_lib/incident-render.ts`;
  const LANE = `${SRC}incident/lanes/chat.ts`;
  const GOOD: FileEntry[] = [
    file(
      ASSEMBLE,
      [
        'import type { Database } from "bun:sqlite";',
        'import { synthesize } from "../agents/_lib/synthesize.ts";',
        'import type { X } from "../connectors/health.ts";',
        'import { dbRun } from "../db/write.ts";',
        "",
      ].join("\n"),
    ),
    file(RENDER, 'import { hardenedPlain } from "./render.ts";\n'),
    file(LANE, 'import { selectServiceMessages } from "../../agents/_lib/oncall-queries.ts";\n'),
    file(`${SRC}incident/assemble.test.ts`, 'import { x } from "../chatops/x.ts";\nfetch("u");\n'),
    file(
      `${SRC}incident/comment.ts`,
      '// import { x } from "../chatops/x.ts"; fetch("u")\nconst s = "fetch(";\ndb.fetch(1);\n',
    ),
    file(`${SRC}agents/_lib/incident-render.test.ts`, 'fetch("u");\n'),
  ];
  const rules = (files: FileEntry[]): string[] =>
    checkIncidentConfinement(files).map((v) => v.rule);
  const bad = (path: string, contents: string): FileEntry[] => [...GOOD, file(path, contents)];

  test("the control passes", () => {
    expect(checkIncidentConfinement(GOOD)).toEqual([]);
  });

  test.each([
    'import { x } from "../chatops/x.ts";',
    'import { x } from "../egress/x.ts";',
    'import { x } from "../federation/x.ts";',
    'import { x } from "../share/x.ts";',
    'import { x } from "../connectors/x.ts";',
    'import { type A, b } from "../connectors/x.ts";',
    'const m = await import("../chatops/x.ts");',
    "const m = await import(`../egress/x.ts`);",
    'const m = require("../egress/x.ts");',
    'export { x } from "../connectors/x.ts";',
    'import type { X } from "../chatops/x.ts";',
    'import "../federation/x.ts";',
  ])("a forbidden import is flagged in both halves of the scope: %s", (body) => {
    expect(rules(bad(ASSEMBLE, body))).toEqual(["incident-forbidden-import"]);
    expect(rules(bad(RENDER, body))).toEqual(["incident-forbidden-import"]);
    expect(rules(bad(LANE, body))).toEqual(["incident-forbidden-import"]);
  });

  test.each([
    'fetch("https://x");',
    'globalThis.fetch("https://x");',
    'Bun.fetch("https://x");',
    'const w = new WebSocket("wss://x");',
    "const x = new XMLHttpRequest();",
    'import { get } from "node:http";',
    'import { get } from "node:https";',
    'import h from "node:http2";',
    'import n from "node:net";',
    'import t from "node:tls";',
    'import d from "node:dgram";',
    'import { fetch } from "undici";',
    "const outbound = fetch;",
    "const b = fetch.bind(globalThis);",
    "const w = window;",
    "const s = self;",
  ])("a network primitive is flagged: %s", (body) => {
    expect(rules(bad(ASSEMBLE, body))).toContain("incident-no-network");
    expect(rules(bad(RENDER, body))).toContain("incident-no-network");
  });

  test("a type-only connectors import, an allowed side-effect import, a comment and a string are fine", () => {
    expect(rules(bad(LANE, 'import type { X } from "../../connectors/health.ts";'))).toEqual([]);
    expect(rules(bad(LANE, 'import "../../db/write.ts";'))).toEqual([]);
    expect(rules(bad(LANE, '// fetch("u")\nconst s = "globalThis";'))).toEqual([]);
  });

  test("files outside the scope and test files are not scanned", () => {
    expect(
      rules(bad(`${SRC}oncall-push/x.ts`, 'import { x } from "../chatops/x.ts"; fetch("u");')),
    ).toEqual([]);
    expect(
      rules(bad(`${SRC}agents/_lib/render.ts`, 'import { x } from "../../chatops/x.ts";')),
    ).toEqual([]);
    expect(rules(bad(`${SRC}incident/x.test.ts`, 'fetch("u");'))).toEqual([]);
  });

  test("BOTH halves of the scope are anchored: dropping either from the scan is reported", () => {
    expect(RULE_ANCHORS).toContain(ASSEMBLE);
    expect(RULE_ANCHORS).toContain(RENDER);
    const withoutLib = RULE_ANCHORS.filter((a) => a !== RENDER).map((relPath) => ({
      relPath,
      contents: "",
    }));
    expect(assertScanIsMeaningful(withoutLib)).toEqual([RENDER]);
    const withoutAssemble = RULE_ANCHORS.filter((a) => a !== ASSEMBLE).map((relPath) => ({
      relPath,
      contents: "",
    }));
    expect(assertScanIsMeaningful(withoutAssemble)).toEqual([ASSEMBLE]);
  });

  test("the real repository satisfies the rule and the checker visits both halves of its scope", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(checkIncidentConfinement(files)).toEqual([]);
    const visited = files.filter(
      (f) =>
        !f.relPath.endsWith(".test.ts") &&
        (f.relPath.startsWith(`${SRC}incident/`) ||
          /agents\/_lib\/incident[\w.-]*\.ts$/.test(f.relPath)),
    );
    expect(visited.some((f) => f.relPath === ASSEMBLE)).toBe(true);
    expect(visited.some((f) => f.relPath === RENDER)).toBe(true);
    expect(visited.some((f) => f.relPath.startsWith(`${SRC}incident/lanes/`))).toBe(true);
    expect(assertScanIsMeaningful(files)).toEqual([]);
  });
});

describe("D46(d) - the incident record tables are written only by their store (Phase 10 IC3)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const STORE = `${SRC}incident/incident-store.ts`;
  const DDL = `${SRC}index/incident-record-v100-sql.ts`;
  const ASSEMBLE = `${SRC}incident/assemble.ts`;
  const ENGINE = `${SRC}incident/incident-engine.ts`;
  const ERASURE = `${SRC}incident/incident-erasure.ts`;
  const RETENTION = `${SRC}incident/incident-retention.ts`;
  const PUSH_STORE = `${SRC}oncall-push/push-store.ts`;
  const LOCAL_INDEX = `${SRC}index/local-index.ts`;
  const DATA_DELETE = `${SRC}commands/data-delete.ts`;
  const SERVICE_ERASURE = `${SRC}index/service-erasure.ts`;
  const GOOD: FileEntry[] = [
    file(
      STORE,
      'export function upsertIncidentRecord() { dbRun(db, "INSERT INTO incident_record (a) VALUES (1)"); dbRun(db, "DELETE FROM incident_record_version WHERE a = ?"); dbRun(db, "UPDATE incident_record SET a = 1"); }\nexport function markRecordChecked() {}\nexport function eraseIncidentRecordsForService() {}\nexport function pruneIncidentRecords() {}\n',
    ),
    file(DDL, 'export const X = ["CREATE TABLE IF NOT EXISTS incident_record (a)"];\n'),
    file(ASSEMBLE, "const r = upsertIncidentRecord(db, i);\n"),
    file(ENGINE, "markRecordChecked(db, id, 1);\n"),
    file(
      ERASURE,
      "export function eraseIncidentDataForService() { eraseIncidentRecordsForService(db, s); deletePushedBriefsForErasure(db, e); countPushedBriefsForErasure(db, e); pruneIncidentRecords(db, 1); }\nexport function pruneIncidentRecordsWithBriefs() {}\n",
    ),
    file(RETENTION, "pruneIncidentRecordsWithBriefs(db, 1);\n"),
    file(
      PUSH_STORE,
      'export function deletePushedBriefsForErasure() { dbRun(db, "DELETE FROM pushed_brief WHERE a"); }\nexport function countPushedBriefsForErasure() {}\n',
    ),
    file(SERVICE_ERASURE, "eraseIncidentDataForService(db, service);\n"),
    file(
      `${SRC}ipc/incident-rpc.ts`,
      'const q = "SELECT * FROM incident_record WHERE id = ?"; // INSERT INTO incident_record\n',
    ),
    file(
      `${SRC}incident/incident-store.test.ts`,
      'db.run("INSERT INTO incident_record VALUES (1)"); upsertIncidentRecord(); pruneIncidentRecords(); db.run("DELETE FROM pushed_brief");\n',
    ),
  ];
  const rules = (files: FileEntry[]): string[] =>
    checkIncidentRecordConfinement(files).map((v) => v.rule);
  const withBad = (path: string, contents: string): FileEntry[] => [...GOOD, file(path, contents)];

  test("the good set is clean", () => {
    expect(checkIncidentRecordConfinement(GOOD)).toEqual([]);
  });

  for (const table of ["incident_record", "incident_record_version"]) {
    for (const [name, sql] of [
      ["INSERT", `dbRun(db, "INSERT INTO ${table} (a) VALUES (1)")`],
      ["DELETE", `dbRun(db, "DELETE FROM ${table}")`],
      ["UPDATE", `dbRun(db, "UPDATE ${table} SET a = 1")`],
      ["INSERT OR REPLACE", `dbRun(db, "INSERT OR REPLACE INTO ${table} (a) VALUES (1)")`],
      ["REPLACE INTO", `dbRun(db, "REPLACE INTO ${table} (a) VALUES (1)")`],
      ["DROP", `dbRun(db, "DROP TABLE ${table}")`],
      ["DROP IF EXISTS", `dbRun(db, "DROP TABLE IF EXISTS ${table}")`],
      ["a multi-line DROP", `dbExec(db, \`DROP TABLE\n  IF  EXISTS\n  main.${table}\`)`],
      ["ALTER", `dbRun(db, "ALTER TABLE ${table} ADD COLUMN x")`],
      ["a quoted name", `dbRun(db, 'INSERT INTO "${table}" (a) VALUES (1)')`],
      ["a bracketed name", `dbRun(db, 'INSERT INTO [${table}] (a) VALUES (1)')`],
      ["a multi-line statement", `dbRun(db, \`INSERT\n  INTO\n  ${table} (a) VALUES (1)\`)`],
      ["a schema-qualified DELETE", `dbRun(db, "DELETE FROM main.${table}")`],
    ] as const) {
      test(`${table}: ${name} outside the store is refused`, () => {
        expect(rules(withBad(`${SRC}incident/lanes/evil.ts`, `${sql};\n`))).toEqual([
          "incident-record-confined",
        ]);
        expect(rules(withBad(`${SRC}ipc/x-rpc.ts`, `${sql};\n`))).toEqual([
          "incident-record-confined",
        ]);
      });
    }
  }

  test("a write verb on pushed_brief outside its store is refused, a read is not", () => {
    for (const sql of [
      'db.run("DELETE FROM pushed_brief")',
      'db.run("INSERT INTO pushed_brief (a) VALUES (1)")',
      'db.run("UPDATE pushed_brief SET a = 1")',
    ]) {
      expect(rules(withBad(ERASURE.replace("erasure", "x"), `${sql};\n`))).toEqual([
        "incident-record-confined",
      ]);
    }
    expect(rules(withBad(`${SRC}ipc/x.ts`, 'db.query("SELECT * FROM pushed_brief");\n'))).toEqual(
      [],
    );
  });

  test("a write verb on incident_alert_decision outside its store is refused, a read is not", () => {
    const path = `${SRC}incident/alert-decider.ts`;
    for (const sql of [
      'dbRun(db, "UPDATE incident_alert_decision SET state = 1")',
      'dbRun(db, "INSERT INTO incident_alert_decision (a) VALUES (1)")',
      'dbRun(db, "DELETE FROM incident_alert_decision")',
    ]) {
      expect(rules(withBad(path, `${sql};\n`))).toEqual(["incident-record-confined"]);
      expect(rules(withBad(`${SRC}incident/alert-decision-store.ts`, `${sql};\n`))).toEqual([]);
    }
    const read = 'db.query("SELECT * FROM incident_alert_decision");\n';
    expect(rules(withBad(path, read))).toEqual([]);
  });

  test("the owner's mark on a cause is written only by its store", () => {
    const write = 'dbRun(db, "DELETE FROM incident_cause");\n';
    expect(rules(withBad(`${SRC}ipc/x.ts`, write))).toEqual(["incident-record-confined"]);
    expect(rules(withBad(`${SRC}incident/cause-store.ts`, write))).toEqual([]);
    const read = 'db.query("SELECT * FROM incident_cause");\n';
    expect(rules(withBad(`${SRC}ipc/x.ts`, read))).toEqual([]);
  });

  test("each guarded identifier is refused outside its allowed files", () => {
    const cases: [string, string[]][] = [
      ["upsertIncidentRecord(db, i);", [ENGINE, ERASURE, RETENTION, LOCAL_INDEX]],
      ["markRecordChecked(db, id, 1);", [ASSEMBLE, ERASURE, RETENTION]],
      ["eraseIncidentRecordsForService(db, s);", [ASSEMBLE, ENGINE, LOCAL_INDEX, DATA_DELETE]],
      ["pruneIncidentRecords(db, 1);", [ASSEMBLE, ENGINE, RETENTION, LOCAL_INDEX]],
      ["eraseIncidentDataForService(db, s);", [ASSEMBLE, ENGINE, STORE, LOCAL_INDEX, DATA_DELETE]],
      ["pruneIncidentRecordsWithBriefs(db, 1);", [ASSEMBLE, ENGINE, LOCAL_INDEX, STORE]],
      ["deletePushedBriefsForErasure(db, e);", [ASSEMBLE, ENGINE, RETENTION, STORE, LOCAL_INDEX]],
      ["countPushedBriefsForErasure(db, e);", [ASSEMBLE, ENGINE, RETENTION, STORE, DATA_DELETE]],
    ];
    for (const [call, paths] of cases) {
      for (const path of paths) {
        const files = [...GOOD.filter((f) => f.relPath !== path), file(path, `${call}\n`)];
        expect(rules(files), `${call} in ${path}`).toEqual(["incident-record-confined"]);
      }
      expect(rules(withBad(`${SRC}connectors/evil-sync.ts`, `${call}\n`)), call).toEqual([
        "incident-record-confined",
      ]);
    }
  });

  test("pruneIncidentRecords does not match its WithBriefs wrapper, and a comment and a read are fine", () => {
    expect(rules(withBad(RETENTION, "pruneIncidentRecordsWithBriefs(db, 1);\n"))).toEqual([]);
    expect(
      rules(
        withBad(
          `${SRC}incident/ok.ts`,
          '// INSERT INTO incident_record; upsertIncidentRecord\nconst q = "SELECT * FROM incident_record_version";\n',
        ),
      ),
    ).toEqual([]);
  });

  test("the store is anchored, and the real repository satisfies the rule", async () => {
    expect(RULE_ANCHORS).toContain(STORE);
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(checkIncidentRecordConfinement(files)).toEqual([]);
    expect(assertScanIsMeaningful(files)).toEqual([]);
  });
});

describe("D46(e) - the incident link is minted only inside incident/ (incident engine IC4)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const MINT = `${SRC}incident/incident-link-mint.ts`;
  const LINK = `${SRC}engine/incident-link.ts`;
  const READERS = [`${SRC}incident/action-links.ts`, `${SRC}audit/incident-replay.ts`];
  const GOOD: FileEntry[] = [
    file(MINT, "export function mintIncidentLink() {}\n"),
    file(
      LINK,
      "export type IncidentLink = { id: string };\nexport function assertIncidentLink() {}\n",
    ),
    file(
      READERS[0] as string,
      'const RE = /^\\{"incident":\\{"id":"/; const p = `{"incident":{"id":"x"`;\n',
    ),
    file(READERS[1] as string, 'const head = `{"incident":{"id":"x"`;\n'),
    file(
      `${SRC}engine/executor.ts`,
      "import { type IncidentLink } from './incident-link.ts';\nconst row = { incident: { id: 1 } };\n",
    ),
    file(`${SRC}incident/incident-link-mint.test.ts`, "mintIncidentLink(db, id);\n"),
    file(
      `${SRC}ipc/x.ts`,
      'const t = x ? "incident" : "alert";\n// mintIncidentLink in a comment\n',
    ),
  ];
  const rules = (files: FileEntry[]): string[] =>
    checkIncidentLinkMinting(files).map((v) => v.rule);
  const withBad = (path: string, contents: string): FileEntry[] => [...GOOD, file(path, contents)];

  test("the good set is clean (comments, tests, a ternary 'incident' and an imported type are not violations)", () => {
    expect(checkIncidentLinkMinting(GOOD)).toEqual([]);
  });

  test("clause (1): mintIncidentLink outside its own module is refused, aliased or called, in every other directory", () => {
    for (const where of [
      `${SRC}incident/incident-engine.ts`,
      `${SRC}engine/executor.ts`,
      `${SRC}ipc/incident-rpc.ts`,
      `${SRC}mcp-sink/capture-act.ts`,
      `${SRC}automation/workflow-write-step.ts`,
    ]) {
      expect(
        rules(withBad(where.replace(".ts", "-x.ts"), "const l = mintIncidentLink(db, id);\n")),
      ).toEqual(["incident-link-minted-in-incident"]);
    }
    expect(
      rules(
        withBad(
          `${SRC}ipc/y.ts`,
          'import { mintIncidentLink as m } from "../incident/incident-link-mint.ts";\n',
        ),
      ),
    ).toEqual(["incident-link-minted-in-incident"]);
  });

  test("IC7a: only the push module is added; a sibling in postmortem/ still fails", () => {
    for (const sibling of ["postmortem-draft.ts", "postmortem-push-x.ts", "other.ts"]) {
      expect(
        rules(withBad(`${SRC}postmortem/${sibling}`, "mintIncidentLink(db, id);\n")),
        sibling,
      ).toEqual(["incident-link-minted-in-incident"]);
    }
  });

  test("a fixture outside incident/ that names mintIncidentLink fails the rule", () => {
    expect(
      rules([...GOOD, file(`${SRC}ipc/evil.ts`, "mintIncidentLink(db, 'inc_x');\n")]),
    ).toHaveLength(1);
  });

  test("clause (2): the link type and its assert are declared only in engine/incident-link.ts", () => {
    for (const decl of [
      "type IncidentLink = { id: string };",
      "interface IncidentLink { id: string }",
      "function assertIncidentLink(x: unknown) {}",
    ]) {
      expect(rules(withBad(`${SRC}engine/other.ts`, `${decl}\n`)), decl).toEqual([
        "incident-link-minted-in-incident",
      ]);
    }
    // naming or importing the type is fine anywhere
    expect(
      rules(
        withBad(
          `${SRC}engine/other.ts`,
          "import type { IncidentLink } from './incident-link.ts';\nconst a: IncidentLink = x;\n",
        ),
      ),
    ).toEqual([]);
  });

  test('clause (3): a quoted "incident":{ key spelled into a row is refused outside the two readers', () => {
    for (const text of [
      'const row = \'{"incident":{"id":"inc_x","version":1}\';',
      'const row = `{"incident":{"id":"x"`;',
      "const row = '{\\\"incident\\\":{';",
    ]) {
      expect(rules(withBad(`${SRC}audit/forged.ts`, `${text}\n`)), text).toEqual([
        "incident-link-minted-in-incident",
      ]);
      expect(rules(withBad(`${SRC}ipc/forged.ts`, `${text}\n`)), text).toEqual([
        "incident-link-minted-in-incident",
      ]);
    }
    // the two readers are allowed to spell it; a comment is not scanned; test files are not scanned
    expect(rules(withBad(`${SRC}audit/ok.ts`, '// {"incident":{"id"\n'))).toEqual([]);
    expect(rules(withBad(`${SRC}audit/ok.test.ts`, 'const r = \'{"incident":{"id"\';\n'))).toEqual(
      [],
    );
  });

  test("the real repository satisfies the rule and both anchors are scanned", async () => {
    expect(RULE_ANCHORS).toContain(MINT);
    expect(RULE_ANCHORS).toContain(LINK);
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(checkIncidentLinkMinting(files)).toEqual([]);
    expect(assertScanIsMeaningful(files)).toEqual([]);
  });
});
