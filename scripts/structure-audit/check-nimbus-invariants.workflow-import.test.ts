import { describe, expect, test } from "bun:test";
import {
  checkWorkflowImportConfinement,
  type FileEntry,
  RULE_ANCHORS,
} from "./check-nimbus-invariants.ts";

describe("D50 - the signed workflow import stays inside its confinement (I59)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const STORE = `${SRC}automation/workflow-import-store.ts`;
  const DDL = `${SRC}index/workflow-import-v101-sql.ts`;
  const IMPORT = `${SRC}automation/workflow-import.ts`;
  const RPC = `${SRC}ipc/workflow-import-rpc.ts`;
  const BUNDLE = `${SRC}automation/workflow-bundle.ts`;
  const PROMPT = `${SRC}automation/workflow-import-prompt.ts`;
  const GOOD: FileEntry[] = [
    file(
      STORE,
      "SELECT 1 FROM workflow_import; export function recordImport() {} export function floorFor() {}",
    ),
    file(DDL, "CREATE TABLE IF NOT EXISTS workflow_import ("),
    file(
      IMPORT,
      'import { upsertWorkflowByName } from "./workflow-store.ts"; import { resolveSaveSchedule } from "./workflow-schedule.ts"; export function importWorkflowBundle() { recordImport(); floorFor(); readImportSource(); signersForName(); }',
    ),
    file(
      RPC,
      'import { signBytesWithShareKey } from "../share/share-keypair.ts"; import { importWorkflowBundle } from "../automation/workflow-import.ts"; const a = "workflow.import"; const b = "workflow.export"; listSources();',
    ),
    file(BUNDLE, 'import { canonicalJson } from "../util/canonical-json.ts";'),
    file(PROMPT, 'import { escapeDiffText } from "../connectors/connector-writes/sanitise.ts";'),
    file(`${SRC}ipc/automation-rpc/workflow.ts`, "upsertWorkflowByName(); listSources();"),
    file(`${SRC}ipc/standing-rpc.ts`, "readImportSource();"),
    file(`${SRC}engine/executor/hitl-required.ts`, 'const t = "workflow.import";'),
    file(`${SRC}ipc/lan-rpc.ts`, 'const t = "workflow.export";'),
    file(`${SRC}engine/standing-rule-step.ts`, "export function standingRuleStep() {}"),
  ];
  const rules = (files: FileEntry[]): string[] =>
    checkWorkflowImportConfinement(files).map((v) => v.rule);

  test("the sanctioned layout is clean", () => {
    expect(checkWorkflowImportConfinement(GOOD)).toEqual([]);
  });

  test("(a) the table is named only by its store and DDL; the writer and floor reads only by the store and the import core", () => {
    const other = file(`${SRC}ipc/automation-rpc.ts`, "SELECT * FROM workflow_import");
    expect(rules([...GOOD, other])).toContain("workflow-import-table-confined");
    for (const body of ["recordImport();", "floorFor();", "signerHistory();"]) {
      expect(rules([...GOOD, file(`${SRC}ipc/x.ts`, body)]), body).toContain(
        "workflow-import-table-confined",
      );
    }
  });

  test("(b) importWorkflowBundle and the two method literals are named only at their sites", () => {
    expect(rules([...GOOD, file(`${SRC}ipc/x.ts`, "importWorkflowBundle();")])).toContain(
      "workflow-import-entry-confined",
    );
    for (const lit of ['"workflow.import"', "'workflow.export'", "`workflow.import`"]) {
      expect(
        rules([...GOOD, file(`${SRC}ipc/server/dispatchers.ts`, `const m = ${lit};`)]),
        lit,
      ).toContain("workflow-import-entry-confined");
    }
    // A longer string that merely starts with the method name is not the literal.
    expect(
      rules([...GOOD, file(`${SRC}ipc/server/dispatchers.ts`, 'const m = "workflow.import: x";')]),
    ).toEqual([]);
  });

  test("(c) a second caller of upsertWorkflowByName is refused", () => {
    for (const path of [`${SRC}mcp-sink/capture-act.ts`, `${SRC}ipc/server/inline-handlers.ts`]) {
      expect(rules([...GOOD, file(path, "upsertWorkflowByName(db)")]), path).toContain(
        "workflow-import-upsert-confined",
      );
    }
  });

  test("(d) the rule and learning path names no provenance, and the import modules name no rule or learning table", () => {
    for (const path of [
      `${SRC}engine/standing-rule-step.ts`,
      `${SRC}standing/standing-rule-derive.ts`,
      `${SRC}standing/approval-learning.ts`,
      `${SRC}standing/standing-rule-store.ts`,
    ]) {
      for (const body of [
        "readImportSource(db, id)",
        "FROM workflow_import",
        'from "../automation/workflow-import-store.ts"',
      ]) {
        expect(rules([...GOOD, file(path, body)]), `${path} ${body}`).toContain(
          "workflow-import-rule-isolation",
        );
      }
    }
    for (const path of [IMPORT, BUNDLE, PROMPT, STORE, RPC]) {
      for (const body of [
        "insertRule(db)",
        "claimFire(db)",
        "standingRuleStep()",
        "FROM standing_rule",
        "standing_streak",
        "standing_suggestion",
      ]) {
        expect(
          rules([...GOOD, file(path, `${file(path, "").contents}${body}`)]),
          `${path} ${body}`,
        ).toContain("workflow-import-rule-isolation");
      }
    }
    // The display reads stay inside their allow-lists.
    expect(rules([...GOOD, file(`${SRC}ipc/x.ts`, "listSources(db)")])).toContain(
      "workflow-import-rule-isolation",
    );
    expect(rules([...GOOD, file(`${SRC}ipc/x.ts`, "signersForName(db, n)")])).toContain(
      "workflow-import-rule-isolation",
    );
  });

  test("(e) the import modules import no ChatOps, egress, federation or share module (but share-keypair), no connectors value (but sanitise) and no network", () => {
    for (const path of [BUNDLE, IMPORT, PROMPT, STORE, RPC]) {
      for (const [imp, why] of [
        ['import { x } from "../chatops/reply-dispatcher.ts";', "chatops"],
        ['import { x } from "../egress/egress-ledger.ts";', "egress"],
        ['import { x } from "../federation/query-gate.ts";', "federation"],
        ['import { x } from "../share/share-gate.ts";', "share"],
        ['import { x } from "../connectors/connector-write-registry.ts";', "a connectors value"],
        [
          'import { x } from "../connectors/connector-writes/preview.ts";',
          "another connector-writes file",
        ],
      ] as const) {
        expect(rules([...GOOD, file(path, imp)]), `${path} ${why}`).toContain(
          "workflow-import-forbidden-import",
        );
      }
      for (const body of [
        'import "node:https";',
        "fetch(url);",
        "new WebSocket(u);",
        'import { x } from "undici";',
      ]) {
        expect(rules([...GOOD, file(path, body)]), `${path} ${body}`).toContain(
          "workflow-import-no-network",
        );
      }
    }
    // A forbidden import that FOLLOWS another on the same line (after a `;`) is still read.
    for (const path of [BUNDLE, IMPORT, PROMPT, STORE, RPC]) {
      expect(
        rules([
          ...GOOD,
          file(
            path,
            'import { a } from "../util/canonical-json.ts"; import { x } from "../share/share-gate.ts";',
          ),
        ]),
        `${path} same-line`,
      ).toContain("workflow-import-forbidden-import");
    }
    // The two named exceptions stay allowed; a type-only connectors import is allowed too, also
    // when it follows another import on the same line.
    expect(
      rules([
        ...GOOD,
        file(BUNDLE, 'import type { X } from "../connectors/connector-write-registry.ts";'),
      ]),
    ).toEqual([]);
    expect(
      rules([
        ...GOOD,
        file(
          PROMPT,
          'import { a } from "../util/canonical-json.ts"; import { escapeDiffText } from "../connectors/connector-writes/sanitise.ts";',
        ),
      ]),
    ).toEqual([]);
  });

  test("(f) the bundle layer, the prompt, the store and the RPC module name no schedule writer; the import core may", () => {
    for (const path of [BUNDLE, PROMPT, STORE, RPC]) {
      for (const body of ["setWorkflowSchedule(db)", "resolveSaveSchedule({})"]) {
        expect(rules([...GOOD, file(path, body)]), `${path} ${body}`).toContain(
          "workflow-import-schedule-isolation",
        );
      }
    }
    expect(rules(GOOD)).toEqual([]);
  });

  test("tests and test helpers are exempt", () => {
    expect(
      rules([
        ...GOOD,
        file(`${SRC}ipc/x.test.ts`, "importWorkflowBundle(); upsertWorkflowByName();"),
      ]),
    ).toEqual([]);
  });

  test("workflow-import.ts is a rule anchor, so a scan that lost it is not meaningful", () => {
    expect(RULE_ANCHORS).toContain(IMPORT);
  });
});
