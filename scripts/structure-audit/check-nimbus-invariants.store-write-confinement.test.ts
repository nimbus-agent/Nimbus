import { describe, expect, test } from "bun:test";
import {
  assertScanIsMeaningful,
  checkChatReadMarkerConfinement,
  checkIncidentFindingConfinement,
  checkItemHistoryConfinement,
  checkWorkSnapshotConfinement,
  type FileEntry,
} from "./check-nimbus-invariants.ts";
import { iterateSourceFiles } from "./lib.ts";

describe("D24 - work_snapshot is written only by the capability's store (Phase 10 MB1)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const STORE = `${SRC}index/work-snapshot-store.ts`;
  const DDL = `${SRC}index/work-snapshot-v91-sql.ts`;
  const CAP = `${SRC}sync/sync-capabilities.ts`;
  const GOOD: FileEntry[] = [
    file(
      STORE,
      'export function replaceWorkSnapshotRows() { dbRun(db, "DELETE FROM work_snapshot WHERE service = ?"); dbRun(db, "INSERT INTO work_snapshot (a) VALUES (1)"); }\n',
    ),
    file(
      DDL,
      'export const X = ["CREATE TABLE IF NOT EXISTS work_snapshot (a)", "DELETE FROM work_snapshot WHERE item_id = OLD.id"];\n',
    ),
    file(CAP, "const r = replaceWorkSnapshotRows(db, s, rel, ids, now);\n"),
    file(
      `${SRC}agents/_lib/x.ts`,
      'const q = "SELECT item_id FROM work_snapshot JOIN item ON 1"; // INSERT INTO work_snapshot\n',
    ),
    file(
      `${SRC}connectors/jira-sync.test.ts`,
      'db.run("INSERT INTO work_snapshot VALUES (1)"); replaceWorkSnapshotRows();\n',
    ),
  ];
  const rules = (files: FileEntry[]): string[] =>
    checkWorkSnapshotConfinement(files).map((v) => v.rule);
  const withBad = (path: string, contents: string): FileEntry[] => [...GOOD, file(path, contents)];

  test("the good set is clean", () => {
    expect(checkWorkSnapshotConfinement(GOOD)).toEqual([]);
  });

  for (const [name, sql] of [
    ["INSERT", 'dbRun(db, "INSERT INTO work_snapshot (a) VALUES (1)")'],
    ["DELETE", 'dbRun(db, "DELETE FROM work_snapshot")'],
    ["UPDATE", 'dbRun(db, "UPDATE work_snapshot SET captured_at = 1")'],
    ["UPDATE OR REPLACE", 'dbRun(db, "UPDATE OR REPLACE work_snapshot SET captured_at = 1")'],
    ["UPDATE OR IGNORE", 'dbRun(db, "UPDATE OR IGNORE work_snapshot SET captured_at = 1")'],
    ["INSERT OR REPLACE", 'dbRun(db, "INSERT OR REPLACE INTO work_snapshot (a) VALUES (1)")'],
    ["REPLACE INTO", 'dbRun(db, "REPLACE INTO work_snapshot (a) VALUES (1)")'],
    ["DROP", 'dbRun(db, "DROP TABLE work_snapshot")'],
    ["ALTER", 'dbRun(db, "ALTER TABLE work_snapshot ADD COLUMN x")'],
    ["a quoted name", "dbRun(db, 'INSERT INTO \"work_snapshot\" (a) VALUES (1)')"],
    ["a bracketed name", "dbRun(db, 'INSERT INTO [work_snapshot] (a) VALUES (1)')"],
    ["a multi-line statement", "dbRun(db, `INSERT\n  INTO\n  work_snapshot (a) VALUES (1)`)"],
    ["a schema-qualified DELETE", 'dbRun(db, "DELETE FROM main.work_snapshot")'],
    ["a schema-qualified UPDATE", 'dbRun(db, "UPDATE main.work_snapshot SET captured_at = 1")'],
    [
      "a quoted schema-qualified INSERT",
      'dbRun(db, \'INSERT INTO "main"."work_snapshot" (a) VALUES (1)\')',
    ],
  ] as const) {
    test(`a syncable with ${name} is refused`, () => {
      expect(rules(withBad(`${SRC}connectors/evil-sync.ts`, `${sql};\n`))).toEqual([
        "work-snapshot-confined",
      ]);
    });
  }

  test("an RPC file deleting from the table is refused", () => {
    expect(rules(withBad(`${SRC}ipc/x-rpc.ts`, 'db.run("DELETE FROM work_snapshot");\n'))).toEqual([
      "work-snapshot-confined",
    ]);
  });

  test("naming the store's writer outside the store and the capability is refused", () => {
    expect(
      rules(
        withBad(
          `${SRC}connectors/evil-sync.ts`,
          "replaceWorkSnapshotRows(db, 'jira', 'assigned', [], 1);\n",
        ),
      ),
    ).toEqual(["work-snapshot-confined"]);
  });

  test("a comment and a read are not violations", () => {
    expect(
      rules(
        withBad(
          `${SRC}connectors/ok-sync.ts`,
          '// INSERT INTO work_snapshot\nconst q = "SELECT * FROM work_snapshot";\n',
        ),
      ),
    ).toEqual([]);
  });

  test("the real repository satisfies the rule and every anchor is scanned", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles()) {
      files.push({ relPath: f.relPath, contents: f.contents });
    }
    expect(checkWorkSnapshotConfinement(files)).toEqual([]);
    expect(assertScanIsMeaningful(files)).toEqual([]);
  });
});

describe("D24 - chat_read_marker is written only by its store (Phase 10 MB4)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const STORE = `${SRC}index/chat-read-marker-store.ts`;
  const DDL = `${SRC}index/chat-read-marker-v92-sql.ts`;
  const CAP = `${SRC}sync/sync-capabilities.ts`;
  const LOCAL_INDEX = `${SRC}index/local-index.ts`;
  const DATA_DELETE = `${SRC}commands/data-delete.ts`;
  const GOOD: FileEntry[] = [
    file(
      STORE,
      'export function setChatReadMarkerRows() { dbRun(db, "INSERT INTO chat_read_marker (a) VALUES (1)"); dbRun(db, "DELETE FROM chat_read_marker WHERE service = ?"); }\nexport function deleteChatReadMarkersForService() {}\n',
    ),
    file(DDL, 'export const X = ["CREATE TABLE IF NOT EXISTS chat_read_marker (a)"];\n'),
    file(CAP, "const r = setChatReadMarkerRows(db, s, markers, opts, now);\n"),
    file(LOCAL_INDEX, "deleteChatReadMarkersForService(this.db, serviceId);\n"),
    file(DATA_DELETE, "deleteChatReadMarkersForService(db, service);\n"),
    file(
      `${SRC}index/slack-unread.ts`,
      'const q = "SELECT k.last_read_ts FROM item JOIN chat_read_marker k ON 1"; // INSERT INTO chat_read_marker\n',
    ),
    file(
      `${SRC}connectors/slack-sync.test.ts`,
      'db.run("INSERT INTO chat_read_marker VALUES (1)"); setChatReadMarkerRows(); deleteChatReadMarkersForService();\n',
    ),
  ];
  const rules = (files: FileEntry[]): string[] =>
    checkChatReadMarkerConfinement(files).map((v) => v.rule);
  const withBad = (path: string, contents: string): FileEntry[] => [...GOOD, file(path, contents)];

  test("the good set is clean", () => {
    expect(checkChatReadMarkerConfinement(GOOD)).toEqual([]);
  });

  for (const [name, sql] of [
    ["INSERT", 'dbRun(db, "INSERT INTO chat_read_marker (a) VALUES (1)")'],
    ["DELETE", 'dbRun(db, "DELETE FROM chat_read_marker")'],
    ["UPDATE", 'dbRun(db, "UPDATE chat_read_marker SET captured_at = 1")'],
    ["UPDATE OR REPLACE", 'dbRun(db, "UPDATE OR REPLACE chat_read_marker SET captured_at = 1")'],
    ["INSERT OR REPLACE", 'dbRun(db, "INSERT OR REPLACE INTO chat_read_marker (a) VALUES (1)")'],
    ["REPLACE INTO", 'dbRun(db, "REPLACE INTO chat_read_marker (a) VALUES (1)")'],
    ["DROP", 'dbRun(db, "DROP TABLE chat_read_marker")'],
    ["ALTER", 'dbRun(db, "ALTER TABLE chat_read_marker ADD COLUMN x")'],
    ["a quoted name", "dbRun(db, 'INSERT INTO \"chat_read_marker\" (a) VALUES (1)')"],
    ["a bracketed name", "dbRun(db, 'INSERT INTO [chat_read_marker] (a) VALUES (1)')"],
    ["a backticked name", "dbRun(db, 'INSERT INTO `chat_read_marker` (a) VALUES (1)')"],
    ["a multi-line statement", "dbRun(db, `INSERT\n  INTO\n  chat_read_marker (a) VALUES (1)`)"],
    ["a schema-qualified DELETE", 'dbRun(db, "DELETE FROM main.chat_read_marker")'],
    ["a spaced schema qualifier", 'dbRun(db, "DELETE FROM main . chat_read_marker")'],
  ] as const) {
    test(`a syncable with ${name} is refused`, () => {
      expect(rules(withBad(`${SRC}connectors/evil-sync.ts`, `${sql};\n`))).toEqual([
        "chat-read-marker-confined",
      ]);
    });
  }

  test("an RPC file deleting from the table is refused", () => {
    expect(
      rules(withBad(`${SRC}ipc/x-rpc.ts`, 'db.run("DELETE FROM chat_read_marker");\n')),
    ).toEqual(["chat-read-marker-confined"]);
  });

  test("the verb and the table on different lines are refused", () => {
    expect(
      rules(withBad(`${SRC}ipc/x-rpc.ts`, "db.run(`DELETE FROM\n  chat_read_marker`);\n")),
    ).toEqual(["chat-read-marker-confined"]);
  });

  test("naming the upsert outside the store and the capability is refused", () => {
    expect(
      rules(
        withBad(
          `${SRC}connectors/evil-sync.ts`,
          "setChatReadMarkerRows(db, 'slack', [], undefined, 1);\n",
        ),
      ),
    ).toEqual(["chat-read-marker-confined"]);
  });

  test("naming the removal outside the store, local-index and data-delete is refused", () => {
    for (const path of [`${SRC}connectors/evil-sync.ts`, CAP]) {
      const files = [...GOOD.filter((f) => f.relPath !== path)];
      files.push(file(path, "deleteChatReadMarkersForService(db, 'slack');\n"));
      expect(rules(files), path).toEqual(["chat-read-marker-confined"]);
    }
  });

  test("a comment and a read are not violations", () => {
    expect(
      rules(
        withBad(
          `${SRC}connectors/ok-sync.ts`,
          '// INSERT INTO chat_read_marker\nconst q = "SELECT * FROM chat_read_marker";\n',
        ),
      ),
    ).toEqual([]);
  });

  test("the real repository satisfies the rule and every anchor is scanned", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles()) {
      files.push({ relPath: f.relPath, contents: f.contents });
    }
    expect(checkChatReadMarkerConfinement(files)).toEqual([]);
    expect(assertScanIsMeaningful(files)).toEqual([]);
  });
});

describe("D46(b) - item_history is written only by its module (Phase 10 IC1)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const STORE = `${SRC}index/item-history.ts`;
  const DDL = `${SRC}index/item-history-v94-sql.ts`;
  const ITEM_STORE = `${SRC}index/item-store.ts`;
  const RETENTION = `${SRC}index/item-history-retention.ts`;
  const DATA_DELETE = `${SRC}commands/data-delete.ts`;
  const GOOD: FileEntry[] = [
    file(
      STORE,
      'export function recordItemUpsertHistory() { dbRun(db, "INSERT INTO item_history (a) VALUES (1)"); dbRun(db, "DELETE FROM item_history WHERE service = ?"); }\nexport function recordItemDeleteHistory() {}\nexport function deleteItemHistoryForService() {}\nexport function pruneItemHistory() {}\n',
    ),
    file(DDL, 'export const X = ["CREATE TABLE IF NOT EXISTS item_history (a)"];\n'),
    file(
      ITEM_STORE,
      "recordItemUpsertHistory(db, b, n);\nrecordItemDeleteHistory(db, r, 1);\ndeleteItemHistoryForService(db, s);\n",
    ),
    file(DATA_DELETE, "deleteItemHistoryForService(db, service);\n"),
    file(RETENTION, "const r = pruneItemHistory(db, o);\n"),
    file(
      `${SRC}agents/_lib/x.ts`,
      'const q = "SELECT h.key FROM item_history h"; // INSERT INTO item_history\n',
    ),
    file(
      `${SRC}connectors/pagerduty-sync.test.ts`,
      'db.run("INSERT INTO item_history VALUES (1)"); recordItemUpsertHistory(); pruneItemHistory();\n',
    ),
  ];
  const rules = (files: FileEntry[]): string[] =>
    checkItemHistoryConfinement(files).map((v) => v.rule);
  const withBad = (path: string, contents: string): FileEntry[] => [...GOOD, file(path, contents)];

  test("the good set is clean", () => {
    expect(checkItemHistoryConfinement(GOOD)).toEqual([]);
  });

  for (const [name, sql] of [
    ["INSERT", 'dbRun(db, "INSERT INTO item_history (a) VALUES (1)")'],
    ["DELETE", 'dbRun(db, "DELETE FROM item_history")'],
    ["UPDATE", 'dbRun(db, "UPDATE item_history SET key = 1")'],
    ["INSERT OR REPLACE", 'dbRun(db, "INSERT OR REPLACE INTO item_history (a) VALUES (1)")'],
    ["REPLACE INTO", 'dbRun(db, "REPLACE INTO item_history (a) VALUES (1)")'],
    ["DROP", 'dbRun(db, "DROP TABLE item_history")'],
    ["DROP IF EXISTS", 'dbRun(db, "DROP TABLE IF EXISTS item_history")'],
    ["a multi-line DROP IF EXISTS", "dbExec(db, `DROP TABLE\n  IF  EXISTS\n  main.item_history`)"],
    ["ALTER", 'dbRun(db, "ALTER TABLE item_history ADD COLUMN x")'],
    ["a quoted name", "dbRun(db, 'INSERT INTO \"item_history\" (a) VALUES (1)')"],
    ["a bracketed name", "dbRun(db, 'INSERT INTO [item_history] (a) VALUES (1)')"],
    ["a multi-line statement", "dbRun(db, `INSERT\n  INTO\n  item_history (a) VALUES (1)`)"],
    ["a schema-qualified DELETE", 'dbRun(db, "DELETE FROM main.item_history")'],
  ] as const) {
    test(`a syncable with ${name} is refused`, () => {
      expect(rules(withBad(`${SRC}connectors/evil-sync.ts`, `${sql};\n`))).toEqual([
        "item-history-confined",
      ]);
    });
  }

  test("an RPC file deleting from the table is refused", () => {
    expect(rules(withBad(`${SRC}ipc/x-rpc.ts`, 'db.run("DELETE FROM item_history");\n'))).toEqual([
      "item-history-confined",
    ]);
  });

  test("a syncable naming a record function is refused", () => {
    expect(
      rules(withBad(`${SRC}connectors/evil-sync.ts`, "recordItemUpsertHistory(db, b, n);\n")),
    ).toEqual(["item-history-confined"]);
    expect(
      rules(withBad(`${SRC}connectors/evil-sync.ts`, "recordItemDeleteHistory(db, r, 1);\n")),
    ).toEqual(["item-history-confined"]);
  });

  test("naming the erasure outside the item store and data-delete is refused", () => {
    for (const path of [`${SRC}connectors/evil-sync.ts`, `${SRC}index/local-index.ts`, RETENTION]) {
      const files = [...GOOD.filter((f) => f.relPath !== path)];
      files.push(file(path, "deleteItemHistoryForService(db, 'slack');\n"));
      expect(rules(files), path).toEqual(["item-history-confined"]);
    }
  });

  test("naming the prune outside the retention module is refused", () => {
    for (const path of [`${SRC}connectors/evil-sync.ts`, ITEM_STORE]) {
      const files = [...GOOD.filter((f) => f.relPath !== path)];
      files.push(file(path, "pruneItemHistory(db, o);\n"));
      expect(rules(files), path).toEqual(["item-history-confined"]);
    }
  });

  test("a comment and a read are not violations", () => {
    expect(
      rules(
        withBad(
          `${SRC}connectors/ok-sync.ts`,
          '// INSERT INTO item_history\nconst q = "SELECT * FROM item_history";\n',
        ),
      ),
    ).toEqual([]);
  });

  test("the real repository satisfies the rule and every anchor is scanned", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles()) {
      files.push({ relPath: f.relPath, contents: f.contents });
    }
    expect(checkItemHistoryConfinement(files)).toEqual([]);
    expect(assertScanIsMeaningful(files)).toEqual([]);
  });
});

describe("D46(f) - the IC8 finding and baseline tables are written only by their store (Phase 10 IC8, I57 (a))", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const rules = (files: FileEntry[]): string[] =>
    checkIncidentFindingConfinement(files).map((v) => v.rule);

  test("the store, the DDL, tests, comments and reads pass", () => {
    expect(
      rules([
        file(
          `${SRC}incident/finding-store.ts`,
          "dbRun(db, `INSERT INTO incident_finding (id) VALUES (?)`);\n",
        ),
        file(
          `${SRC}index/incident-predict-v103-sql.ts`,
          "CREATE TABLE IF NOT EXISTS anomaly_baseline (x);\n",
        ),
        file(`${SRC}incident/x.test.ts`, "db.run('DELETE FROM anomaly_baseline');\n"),
        file(
          `${SRC}incident/predict-pass.ts`,
          "// UPDATE incident_finding SET x\nconst q = 'SELECT * FROM incident_finding';\n",
        ),
      ]),
    ).toEqual([]);
  });

  test("a write anywhere else is a violation, for each verb and both tables", () => {
    expect(
      rules([
        file(
          `${SRC}incident/predict-pass.ts`,
          "db.run('UPDATE incident_finding SET cleared_at_ms = 1');\n",
        ),
        file(
          `${SRC}watcher/anomaly-notifier.ts`,
          'db.run("INSERT OR REPLACE INTO anomaly_baseline VALUES (1)");\n',
        ),
        file(`${SRC}ipc/incident-rpc.ts`, 'db.run(`DELETE FROM "incident_finding"`);\n'),
      ]),
    ).toEqual([
      "incident-finding-table-confined",
      "incident-finding-table-confined",
      "incident-finding-table-confined",
    ]);
  });

  test("files outside the gateway source are not scanned", () => {
    expect(rules([file("packages/cli/src/x.ts", "DELETE FROM incident_finding")])).toEqual([]);
  });
});
