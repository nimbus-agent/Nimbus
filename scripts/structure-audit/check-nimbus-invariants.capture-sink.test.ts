import { describe, expect, test } from "bun:test";
import {
  checkActDoorConfinement,
  checkAgentProvenanceWriters,
  checkCaptureGateCallers,
  checkCaptureGateImporters,
  checkCaptureTableConfinement,
  type FileEntry,
} from "./check-nimbus-invariants.ts";

describe("D32(a) — the capture table is named only by its store and its DDL", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const store = "packages/gateway/src/mcp-sink/capture-store.ts";
  const sql = "packages/gateway/src/index/capture-v67-sql.ts";

  test("allows the store and the V67 SQL module", () => {
    expect(
      checkCaptureTableConfinement([
        file(store, "SELECT * FROM capture WHERE id = ?"),
        file(sql, "CREATE TABLE IF NOT EXISTS capture ("),
      ]),
    ).toEqual([]);
  });

  test("allows the V97 rebuild SQL, and the same SQL anywhere else is a violation", () => {
    const rebuild = "DROP TABLE capture; ALTER TABLE capture_v97 RENAME TO capture";
    expect(
      checkCaptureTableConfinement([
        file("packages/gateway/src/index/agent-door-v97-sql.ts", rebuild),
      ]),
    ).toEqual([]);
    expect(
      checkCaptureTableConfinement([
        file("packages/gateway/src/connectors/connector-writes/agent-door.ts", rebuild),
      ]),
    ).toHaveLength(1);
  });

  test.each([
    ["a read", "SELECT 1 FROM capture"],
    ["a write", "INSERT INTO capture (id) VALUES (?)"],
    ["an update", "UPDATE capture SET state = 'x'"],
    ["a quoted name", 'SELECT 1 FROM "capture"'],
    ["a backtick name", "SELECT 1 FROM `capture`"],
    ["a bracket name", "SELECT 1 FROM [capture]"],
    ["a comma join", "SELECT 1 FROM item, capture"],
    ["an UPDATE OR clause", "UPDATE OR IGNORE capture SET x = 1"],
    ["an INSERT OR REPLACE", "INSERT OR REPLACE INTO capture (id) VALUES (1)"],
    ["a schema-qualified name", "SELECT 1 FROM main.capture"],
    ["a quoted schema-qualified name", 'SELECT 1 FROM "main"."capture"'],
    ["a foreign key", "FOREIGN KEY (a) REFERENCES capture(id)"],
    ["an index target", "CREATE INDEX idx_capture_state ON capture (state)"],
    ["an IF NOT EXISTS index target", "CREATE UNIQUE INDEX IF NOT EXISTS i ON main.capture(id)"],
    ["a trigger target", "CREATE TRIGGER t AFTER UPDATE OF state, item_id ON capture BEGIN"],
  ])("FAILS on %s from anywhere else", (_n, sqlText) => {
    expect(
      checkCaptureTableConfinement([file("packages/gateway/src/ipc/capture-rpc.ts", sqlText)]),
    ).toHaveLength(1);
  });

  test("does not match look-alike identifiers or comments", () => {
    expect(
      checkCaptureTableConfinement([
        file(
          "packages/gateway/src/x.ts",
          "SELECT 1 FROM capture_log; // FROM capture\nconst tribalCapture = 1;",
        ),
        file("packages/gateway/src/y.ts", "CREATE INDEX i ON capture_log(id)"),
        file("packages/gateway/src/z.ts", 'log("index rebuilt on capture of the sync state")'),
      ]),
    ).toEqual([]);
  });

  test("ignores test files", () => {
    expect(
      checkCaptureTableConfinement([file("packages/gateway/src/x.test.ts", "FROM capture")]),
    ).toEqual([]);
  });
});

describe("D32(d) — agent-row writers are reachable only through capture-native.ts", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });

  test("allows the definitions, capture-native and the gate", () => {
    expect(
      checkAgentProvenanceWriters([
        file(
          "packages/gateway/src/decisions/decision-store.ts",
          "export function insertAgentDecision() {}\nexport function deleteAgentDecision() {}",
        ),
        file(
          "packages/gateway/src/glossary/glossary-store.ts",
          "export function upsertAgentTerm() {}\nexport function deleteAgentTerm() {}",
        ),
        file(
          "packages/gateway/src/mcp-sink/capture-native.ts",
          "insertAgentDecision(db, d); upsertAgentTerm(db, t); export function writeCaptureNative() {}",
        ),
        file(
          "packages/gateway/src/mcp-sink/capture-gate.ts",
          "writeCaptureNative(db, p); revokeCaptureNative(db, r, false);",
        ),
        file("packages/gateway/src/x.test.ts", "insertAgentDecision(db, d)"),
      ]),
    ).toEqual([]);
  });

  test.each([
    [
      "a writer called from the decisions pass",
      "packages/gateway/src/decisions/decision-extract.ts",
      "insertAgentDecision(db, d);",
    ],
    [
      "a writer aliased on import",
      "packages/gateway/src/agents/x.ts",
      'import { upsertAgentTerm as up } from "../glossary/glossary-store.ts";',
    ],
    [
      "capture-native called around the gate",
      "packages/gateway/src/ipc/capture-rpc.ts",
      "writeCaptureNative(db, p);",
    ],
    [
      "a revoke inverse called elsewhere",
      "packages/gateway/src/platform/assemble.ts",
      "revokeCaptureNative(db, r, true);",
    ],
  ])("FAILS on %s", (_n, relPath, src) => {
    expect(checkAgentProvenanceWriters([file(relPath, src)])).toHaveLength(1);
  });

  test("flags a namespace-import call and a re-export; ignores code outside gateway src", () => {
    expect(
      checkAgentProvenanceWriters([
        file("packages/gateway/src/agents/y.ts", "gs.upsertAgentTerm(db, t);"),
      ]),
    ).toHaveLength(1);
    expect(
      checkAgentProvenanceWriters([
        file(
          "packages/gateway/src/agents/z.ts",
          'export { deleteAgentTerm } from "../glossary/glossary-store.ts";',
        ),
      ]),
    ).toHaveLength(1);
    expect(
      checkAgentProvenanceWriters([file("packages/cli/src/x.ts", "gs.upsertAgentTerm(db, t);")]),
    ).toEqual([]);
  });

  test("ignores a mention in a comment or a string", () => {
    expect(
      checkAgentProvenanceWriters([
        file(
          "packages/gateway/src/x.ts",
          '// insertAgentDecision is capture-only\nconst s = "upsertAgentTerm";',
        ),
      ]),
    ).toEqual([]);
  });
});

describe("D32(c) — capture-gate.ts is value-imported only by the two RPC modules", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const rpc = "packages/gateway/src/ipc/capture-rpc.ts";
  const approvals = "packages/gateway/src/ipc/approvals-rpc.ts";

  test("AD2: approvals-rpc.ts may value-import the gate", () => {
    expect(
      checkCaptureGateImporters([
        file(approvals, 'import { acceptCapture } from "../mcp-sink/capture-gate.ts";'),
      ]),
    ).toEqual([]);
  });

  test("AD2: a bare ipc/approvals-rpc.ts entry would not exempt the file (full repo-relative paths only)", () => {
    expect(
      checkCaptureGateImporters([
        file(
          "ipc/approvals-rpc.ts",
          'import { acceptCapture } from "../mcp-sink/capture-gate.ts";',
        ),
      ]),
    ).toEqual([]); // outside packages/gateway/src/: not scanned at all
    expect(
      checkCaptureGateImporters([
        file(
          "packages/gateway/src/ipc/x-approvals-rpc.ts",
          'import { acceptCapture } from "../mcp-sink/capture-gate.ts";',
        ),
      ]),
    ).toHaveLength(1);
  });

  test("AD2: approvals-rpc.ts importing the executor is not a D32(c)/(f) matter (outside mcp-sink/)", () => {
    expect(
      checkCaptureGateImporters([
        file(approvals, 'import { ToolExecutor } from "../engine/executor.ts";'),
      ]),
    ).toEqual([]);
    expect(
      checkActDoorConfinement([
        file(approvals, 'import { ToolExecutor } from "../engine/executor.ts";'),
      ]),
    ).toEqual([]);
  });

  test("allows the rpc value import and type imports anywhere", () => {
    expect(
      checkCaptureGateImporters([
        file(rpc, 'import { submitCapture } from "../mcp-sink/capture-gate.ts";'),
        file(
          "packages/gateway/src/platform/assemble.ts",
          'import type { CaptureGateDeps } from "../mcp-sink/capture-gate.ts";',
        ),
        file("packages/gateway/src/y.ts", 'export type { X } from "../mcp-sink/capture-gate.ts";'),
        file("packages/gateway/src/x.test.ts", 'import * as g from "../mcp-sink/capture-gate.ts";'),
        file(
          "packages/gateway/src/z.ts",
          'import "./polyfill"\nimport type { Y } from "../mcp-sink/capture-gate.ts"',
        ),
      ]),
    ).toEqual([]);
  });

  test.each([
    ["a barrel export *", 'export * from "../mcp-sink/capture-gate.ts";'],
    ["a namespace import", 'import * as gate from "../mcp-sink/capture-gate.ts";'],
    ["a value import", 'import { CaptureGateDeps } from "../mcp-sink/capture-gate";'],
    ["a multi-line import", 'import {\n  a,\n  b,\n} from "../mcp-sink/capture-gate.ts";'],
    ["a dynamic import", 'const g = await import("../mcp-sink/capture-gate.ts");'],
    ["a side-effect import", 'import "../mcp-sink/capture-gate.ts";'],
    [
      "a value import after a semicolon-free type import",
      'import type { X } from "./other"\nimport * as gate from "../mcp-sink/capture-gate.ts"',
    ],
    [
      "a value import after a semicolon-free side-effect import",
      'import "./polyfill"\nimport { a } from "../mcp-sink/capture-gate.ts"',
    ],
  ])("FAILS on %s outside the two RPC modules", (_n, src) => {
    expect(
      checkCaptureGateImporters([file("packages/gateway/src/platform/assemble.ts", src)]),
    ).toHaveLength(1);
    expect(
      checkCaptureGateImporters([file("packages/gateway/src/ipc/x-rpc.ts", src)]),
    ).toHaveLength(1);
    expect(checkCaptureGateImporters([file(approvals, src)])).toEqual([]);
  });

  test("ignores a mention in a comment and unrelated modules", () => {
    expect(
      checkCaptureGateImporters([
        file(
          "packages/gateway/src/x.ts",
          '// import { a } from "./capture-gate.ts";\nimport { b } from "./capture-gates.ts";',
        ),
      ]),
    ).toEqual([]);
  });
});

describe("D32(b) — gate entry points are called only from the two RPC modules", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const approvals = "packages/gateway/src/ipc/approvals-rpc.ts";

  test("AD2: approvals-rpc.ts may name all five", () => {
    expect(
      checkCaptureGateCallers([
        file(
          approvals,
          "submitCapture(a); acceptCapture(a); rejectCapture(a); revokeCapture(a); purgeCapture(a);",
        ),
      ]),
    ).toEqual([]);
  });

  test.each(["submitCapture", "acceptCapture", "rejectCapture", "revokeCapture", "purgeCapture"])(
    "AD2: %s named in a THIRD module (a new ipc/x-rpc.ts) fails",
    (fn) => {
      expect(
        checkCaptureGateCallers([file("packages/gateway/src/ipc/x-rpc.ts", `${fn}(a, b, c)`)]),
      ).toHaveLength(1);
    },
  );

  test("AD2: an aliased import (acceptCapture as ac) in a third module fails", () => {
    expect(
      checkCaptureGateCallers([
        file(
          "packages/gateway/src/ipc/x-rpc.ts",
          'import { acceptCapture as ac } from "../mcp-sink/capture-gate.ts";',
        ),
      ]),
    ).toHaveLength(1);
  });

  test("allows the rpc dispatcher and the gate's own definitions", () => {
    expect(
      checkCaptureGateCallers([
        file(
          "packages/gateway/src/ipc/capture-rpc.ts",
          "submitCapture(c.gate, c.caller, p); revokeCapture(a, b, c);",
        ),
        file(
          "packages/gateway/src/mcp-sink/capture-gate.ts",
          "export function submitCapture(deps) {}",
        ),
      ]),
    ).toEqual([]);
  });

  test.each(["submitCapture", "acceptCapture", "rejectCapture", "revokeCapture", "purgeCapture"])(
    "FAILS when %s is called anywhere else",
    (fn) => {
      expect(
        checkCaptureGateCallers([
          file("packages/gateway/src/platform/assemble.ts", `${fn}(deps, caller, x)`),
        ]),
      ).toHaveLength(1);
    },
  );

  test("an aliased import is also caught", () => {
    expect(
      checkCaptureGateCallers([
        file(
          "packages/gateway/src/x.ts",
          'import { submitCapture as sc } from "../mcp-sink/capture-gate.ts";',
        ),
      ]),
    ).toHaveLength(1);
  });
});
