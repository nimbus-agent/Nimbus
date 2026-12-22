import { describe, expect, test } from "bun:test";
import {
  assertScanIsMeaningful,
  checkBeforeStateRead,
  checkIncidentConfinement,
  checkIncidentLinkMinting,
  checkIncidentRemediationConfinement,
  checkRunbookConfinement,
  type FileEntry,
  RULE_ANCHORS,
} from "./check-nimbus-invariants.ts";
import { iterateSourceFiles } from "./lib.ts";

describe("D46(c) - an engine-proposed action is built in one module (Phase 10 IC5a, I57 (b))", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const REMEDIATION = `${SRC}incident/remediation.ts`;
  const STORE = `${SRC}incident/proposal-store.ts`;
  const DDL = `${SRC}index/incident-proposal-v102-sql.ts`;
  const TYPES = `${SRC}engine/types.ts`;
  const RUN_ASK = `${SRC}engine/run-ask.ts`;
  const MAIN = `${SRC}gateway-main.ts`;
  const EXECUTOR = `${SRC}engine/executor.ts`;
  const DRY_RUN_BODY = (inner: string): string =>
    `class T {\n  async readBeforeOnly(planned: PlannedAction): Promise<BeforeOnlyOutcome> {\n    ${inner}\n  }\n}\n`;
  const GOOD: FileEntry[] = [
    file(
      REMEDIATION,
      "function buildRemediationAction() { return { type: 't', engineProposal: { proposalId: 'p' } }; }\n",
    ),
    file(
      STORE,
      "db.run(`UPDATE incident_proposal SET status = 'x'`); // DELETE FROM incident_engine_state\n",
    ),
    file(DDL, "CREATE TABLE IF NOT EXISTS incident_proposal (id TEXT);\n"),
    file(TYPES, "export type PlannedAction = { engineProposal?: EngineProposal };\n"),
    file(RUN_ASK, "export function buildRemediationExecutor(p) { return null; }\n"),
    file(MAIN, "platform.bind(() => buildRemediationExecutor({}));\n"),
    file(
      EXECUTOR,
      "const p = action.engineProposal;\nif (action.engineProposal !== undefined) {}\n" +
        DRY_RUN_BODY("const before = await this.captureBeforePhase(action, undefined, scope);"),
    ),
    file(
      `${SRC}incident/x.test.ts`,
      "const a = { engineProposal: 1 }; buildRemediationAction(); db.run('DELETE FROM incident_proposal');\n",
    ),
    file(
      `${SRC}incident/c.ts`,
      "// engineProposal: x; buildRemediationAction(); INSERT INTO incident_proposal\nconst s = 'buildRemediationExecutor';\n",
    ),
    file(
      `${SRC}incident/proposals.ts`,
      "db.query('SELECT * FROM incident_proposal WHERE id = ?');\n",
    ),
  ];
  const rules = (files: FileEntry[]): string[] =>
    checkIncidentRemediationConfinement(files).map((v) => v.rule);
  const bad = (path: string, contents: string): FileEntry[] => [...GOOD, file(path, contents)];

  test("the control: the allowed shape is clean (reads, comments, strings and tests are not violations)", () => {
    expect(checkIncidentRemediationConfinement(GOOD)).toEqual([]);
  });

  test("clause 1: the engineProposal key is set or declared only in remediation.ts and engine/types.ts", () => {
    for (const text of [
      "const a = { engineProposal: { proposalId: 'p' } };",
      "const a = { 'engineProposal': 1 };",
      "type X = { engineProposal?: Y };",
      "a = { ...b, engineProposal : c };",
    ]) {
      expect(rules(bad(`${SRC}ipc/forge.ts`, `${text}\n`)), text).toEqual([
        "engine-proposal-key-confined",
      ]);
      expect(rules(bad(`${SRC}mcp-sink/forge.ts`, `${text}\n`)), text).toEqual([
        "engine-proposal-key-confined",
      ]);
    }
    // The executor, the prompt and the audit row only READ it.
    expect(rules(bad(`${SRC}engine/y.ts`, "const p = action.engineProposal;\n"))).toEqual([]);
  });

  test("clause 2: a write verb on either table outside the store and the DDL", () => {
    for (const verb of [
      "INSERT INTO incident_proposal (id) VALUES (1)",
      "UPDATE incident_proposal SET status = 'executed'",
      "DELETE FROM incident_proposal",
      "UPDATE incident_engine_state SET value = 'off'",
      "INSERT OR REPLACE INTO incident_engine_state (key) VALUES ('advisory')",
      "DROP TABLE IF EXISTS incident_proposal",
    ]) {
      expect(rules(bad(`${SRC}incident/remediation-x.ts`, `db.run("${verb}");\n`)), verb).toEqual([
        "incident-proposal-table-confined",
      ]);
      expect(rules(bad(`${SRC}ipc/incident-rpc.ts`, `db.run("${verb}");\n`)), verb).toEqual([
        "incident-proposal-table-confined",
      ]);
    }
    // remediation.ts itself must not write the tables either: only the store does.
    expect(
      rules([
        ...GOOD.filter((f) => f.relPath !== REMEDIATION),
        file(REMEDIATION, 'db.run("UPDATE incident_proposal SET a = 1");\n'),
      ]),
    ).toEqual(["incident-proposal-table-confined"]);
  });

  test("clause 5 (Phase 17): readBeforeOnly is called only in remediation.ts and its body never gates, asks or dispatches the write", () => {
    expect(rules(bad(`${SRC}ipc/x.ts`, "await executor.readBeforeOnly(a);\n"))).toEqual([
      "remediation-dry-run-confined",
    ]);
    expect(rules(bad(`${SRC}ipc/y.ts`, "// executor.readBeforeOnly(a)\n"))).toEqual([]);
    expect(
      rules([
        ...GOOD.filter((f) => f.relPath !== REMEDIATION),
        file(REMEDIATION, "await executor.readBeforeOnly(buildRemediationAction());\n"),
      ]),
    ).toEqual([]);
    const withBody = (inner: string): FileEntry[] => [
      ...GOOD.filter((f) => f.relPath !== EXECUTOR),
      file(EXECUTOR, DRY_RUN_BODY(inner)),
    ];
    for (const inner of [
      "return this.gateWithin(action, undefined, scope);",
      "return this.approvalPhase(action, p, c, r);",
      "this.dispatchBoundPhase(action, scope);",
      "return this.execute(action);",
      "await this.connectors.dispatch(action);",
    ]) {
      expect(rules(withBody(inner)), inner).toEqual(["remediation-dry-run-confined"]);
    }
    // A comment naming them is not a call; a missing method is itself a violation.
    expect(rules(withBody("// this.gateWithin(action) is never called here"))).toEqual([]);
    // So is a string naming one; a real call beside such a string still fails.
    expect(rules(withBody('const note = "this.execute(action)";'))).toEqual([]);
    expect(rules(withBody("const note = `this.gateWithin(action)`;"))).toEqual([]);
    expect(
      rules(withBody('const note = "this.execute(action)"; return this.execute(action);')),
    ).toEqual(["remediation-dry-run-confined"]);
    expect(
      rules([...GOOD.filter((f) => f.relPath !== EXECUTOR), file(EXECUTOR, "class T {}\n")]),
    ).toEqual(["remediation-dry-run-confined"]);
  });

  test("clause 3: buildRemediationAction is named only in remediation.ts", () => {
    expect(rules(bad(`${SRC}ipc/x.ts`, "buildRemediationAction(a);\n"))).toEqual([
      "remediation-action-builder-confined",
    ]);
    expect(
      rules(
        bad(
          `${SRC}incident/proposals-x.ts`,
          "import { buildRemediationAction as b } from './remediation.ts';\n",
        ),
      ),
    ).toEqual(["remediation-action-builder-confined"]);
  });

  test("clause 4: buildRemediationExecutor is named only in run-ask.ts and gateway-main.ts", () => {
    expect(rules(bad(`${SRC}ipc/x.ts`, "buildRemediationExecutor({});\n"))).toEqual([
      "remediation-executor-confined",
    ]);
    expect(
      rules(
        bad(
          `${SRC}platform/assemble.ts`,
          "import { buildRemediationExecutor } from '../engine/run-ask.ts';\n",
        ),
      ),
    ).toEqual(["remediation-executor-confined"]);
  });

  test("the real repository satisfies the rule and remediation.ts is an anchor that is scanned", async () => {
    expect(RULE_ANCHORS).toContain(REMEDIATION);
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(files.some((f) => f.relPath === REMEDIATION)).toBe(true);
    expect(checkIncidentRemediationConfinement(files)).toEqual([]);
    expect(assertScanIsMeaningful(files)).toEqual([]);
  });
});

describe("D46(a) carve-out and D46(e) / D40(b) for the remediation module (Phase 10 IC5a)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const VALUE_IMPORT =
    'import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";\n';

  test("D46(a): remediation.ts may import the write table as a value; proposals.ts and the store may not", () => {
    expect(checkIncidentConfinement([file(`${SRC}incident/remediation.ts`, VALUE_IMPORT)])).toEqual(
      [],
    );
    for (const where of [
      "incident/proposals.ts",
      "incident/proposal-store.ts",
      "incident/other.ts",
    ]) {
      expect(
        checkIncidentConfinement([file(`${SRC}${where}`, VALUE_IMPORT)]).map((v) => v.rule),
      ).toEqual(["incident-forbidden-import"]);
    }
    // The carve-out is exactly one file: egress is still forbidden even there? No: it is carved out whole, so the
    // rule for it is D46(c) alone. A near-miss name is NOT carved out.
    expect(
      checkIncidentConfinement([file(`${SRC}incident/remediation-x.ts`, VALUE_IMPORT)]).map(
        (v) => v.rule,
      ),
    ).toEqual(["incident-forbidden-import"]);
  });

  test("D46(e): remediation.ts may call mintIncidentLink; nothing else but its own module may", () => {
    expect(
      checkIncidentLinkMinting([
        file(`${SRC}incident/remediation.ts`, "mintIncidentLink(db, id);\n"),
      ]),
    ).toEqual([]);
    expect(
      checkIncidentLinkMinting([
        file(`${SRC}incident/remediation-x.ts`, "mintIncidentLink(db, id);\n"),
      ]).map((v) => v.rule),
    ).toEqual(["incident-link-minted-in-incident"]);
  });

  test("D40(b): a runner built inside newRemediationExecutor is the third carrier; anywhere else in run-ask.ts is not", () => {
    const BEFORE = file(
      `${SRC}engine/before-state.ts`,
      'const S = ".before.read";\nexport function createBeforeStateRunner() {}\nexport function isBeforeReadActionType() {}',
    );
    const EXEC = file(`${SRC}engine/executor.ts`, "if (isBeforeReadActionType(action.type)) {}");
    const REG = file(
      `${SRC}connectors/registry.ts`,
      "if (!isBeforeReadActionType(t)) return; // .before.read",
    );
    const runAsk = (body: string) =>
      file(
        `${SRC}engine/run-ask.ts`,
        `import { createBeforeStateRunner } from "./before-state.ts";\n${body}`,
      );
    const ok = runAsk(
      "function newRemediationExecutor(p) {\n  return x(createBeforeStateRunner());\n}\n",
    );
    expect(checkBeforeStateRead([BEFORE, EXEC, REG, ok])).toEqual([]);
    const stray = runAsk(
      "export function buildRemediationExecutor(p) {\n  return x(createBeforeStateRunner());\n}\nfunction newRemediationExecutor(p) {\n  return x(createBeforeStateRunner());\n}\n",
    );
    expect(checkBeforeStateRead([BEFORE, EXEC, REG, stray]).map((v) => v.rule)).toEqual([
      "before-state-runner-confined",
    ]);
  });
});

describe("D46(g) - a runbook step is built in one module (Phase 10 IC6, I57 (c))", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const rules = (files: FileEntry[]): string[] => checkRunbookConfinement(files).map((v) => v.rule);

  test("the owners, tests, comments and reads pass", () => {
    expect(
      rules([
        file(
          `${SRC}runbook/runbook-run.ts`,
          "const a = { runbookStep: { runbook } }; runbookReadActionType(s); loadRunbooks(d);",
        ),
        file(`${SRC}engine/types.ts`, "runbookStep?: RunbookStepRef;"),
        file(
          `${SRC}engine/runbook-read.ts`,
          'const S = ".runbook.read"; export function runbookReadActionType() {}',
        ),
        file(`${SRC}runbook/runbook-loader.ts`, "export function loadRunbooks() {}"),
        file(
          `${SRC}incident/runbook-step-store.ts`,
          "dbRun(db, `INSERT INTO incident_runbook_step (x) VALUES (?)`);",
        ),
        file(
          `${SRC}index/incident-runbook-v104-sql.ts`,
          "CREATE TABLE IF NOT EXISTS incident_runbook_step (x)",
        ),
        file(`${SRC}engine/executor.ts`, "if (action.runbookStep !== undefined) lines.push(x);"),
        file(
          `${SRC}runbook/x.test.ts`,
          "const a = { runbookStep: 1 }; db.run('DELETE FROM incident_runbook_step');",
        ),
        file(
          `${SRC}ipc/incident-rpc.ts`,
          "// runbookStep: x; .runbook.read\nconst q = 'SELECT * FROM incident_runbook_step';",
        ),
      ]),
    ).toEqual([]);
  });

  test("each clause outside its owners is a violation", () => {
    expect(rules([file(`${SRC}incident/remediation.ts`, "const a = { runbookStep: x };")])).toEqual(
      ["runbook-step-key-confined"],
    );
    expect(rules([file(`${SRC}ipc/x.ts`, 'const a = { "runbookStep": x };')])).toEqual([
      "runbook-step-key-confined",
    ]);
    // An assignment and a shorthand key set it too; a comparison and a read do not.
    expect(rules([file(`${SRC}ipc/x.ts`, "action.runbookStep = step;")])).toEqual([
      "runbook-step-key-confined",
    ]);
    expect(rules([file(`${SRC}ipc/x.ts`, "const a = { type, runbookStep };")])).toEqual([
      "runbook-step-key-confined",
    ]);
    expect(
      rules([
        file(
          `${SRC}ipc/x.ts`,
          "if (a.runbookStep !== undefined && a.runbookStep == b) f(a.runbookStep);",
        ),
      ]),
    ).toEqual([]);
    expect(
      rules([file(`${SRC}ipc/x.ts`, "db.run('UPDATE incident_runbook_step SET status = 1');")]),
    ).toEqual(["incident-runbook-table-confined"]);
    expect(rules([file(`${SRC}engine/agent.ts`, 'const t = s + ".runbook.read";')])).toEqual([
      "runbook-read-type-confined",
    ]);
    expect(rules([file(`${SRC}engine/agent.ts`, "const t = runbookReadActionType(s);")])).toEqual([
      "runbook-read-type-confined",
    ]);
    expect(rules([file(`${SRC}ipc/x.ts`, "const r = loadRunbooks(dir);")])).toEqual([
      "runbook-dir-confined",
    ]);
  });

  test("files outside the gateway source are not scanned, and runbook-run.ts is an anchor", () => {
    expect(
      rules([file("packages/cli/src/x.ts", "const a = { runbookStep: 1 }; loadRunbooks();")]),
    ).toEqual([]);
    expect(RULE_ANCHORS).toContain(`${SRC}runbook/runbook-run.ts`);
  });
});
