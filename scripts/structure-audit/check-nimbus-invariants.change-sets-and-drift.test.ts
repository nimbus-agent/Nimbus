import { describe, expect, test } from "bun:test";
import {
  checkBoundCapabilities,
  checkDriftCheckConfined,
  checkIacDiscard,
  type FileEntry,
} from "./check-nimbus-invariants.ts";
import { iterateSourceFiles } from "./lib.ts";

describe("D42(h) — the bound IaC capabilities are reached only from the preflight and prepare phases (I54)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const EXECUTOR = "packages/gateway/src/engine/executor.ts";
  const REGISTRY = "packages/gateway/src/connectors/registry.ts";
  const TYPES = "packages/gateway/src/engine/types.ts";
  const OTHER = "packages/gateway/src/ipc/other.ts";
  const EXECUTOR_GOOD = [
    "class ToolExecutor {",
    "  private async preflightPhase(action, record, scope) {",
    "    const capabilities = this.connectors.boundWriteCapabilities;",
    "    return capabilities.preflight(id, input);",
    "  }",
    "  private async preparePhase(action, opts, scope) {",
    "    const capabilities = this.connectors.boundWriteCapabilities;",
    "    return { settle: (id, ctx) => capabilities.settle(id, ctx) };",
    "  }",
    "  async checkTerraformDrift(workingDirectory) {",
    "    const capabilities = this.connectors.boundWriteCapabilities;",
    "    await capabilities.preflight(id, input);",
    "    return { settle: (id, ctx) => capabilities.settle(id, { ...ctx, driftCheck: true }) };",
    "  }",
    "  private other() {}",
    "}",
    "",
  ].join("\n");
  const GOOD = [
    file(EXECUTOR, EXECUTOR_GOOD),
    file(TYPES, "export interface ConnectorDispatcher { readonly boundWriteCapabilities?: X; }"),
    file(
      REGISTRY,
      "const caps: BoundWriteCapabilities = { a }; const d = { boundWriteCapabilities: caps };",
    ),
  ];
  const rules = (files: FileEntry[]): string[] => checkBoundCapabilities(files).map((v) => v.rule);
  const swap = (contents: string): FileEntry[] =>
    GOOD.map((f) => (f.relPath === EXECUTOR ? file(EXECUTOR, contents) : f));
  const otherBody = (body: string): string => EXECUTOR_GOOD.replace("private other() {}", body);

  test("the control: the allowed shape is clean", () => {
    expect(checkBoundCapabilities(GOOD)).toEqual([]);
  });

  test("(h1) FAILS on the member named, or a capability built, outside the registry", () => {
    expect(rules([...GOOD, file(OTHER, "d.boundWriteCapabilities;")])).toEqual([
      "bound-capability-confined",
    ]);
    for (const body of [
      "const c: BoundWriteCapabilities = { settle, preflight };",
      "function f(): BoundWriteCapabilities { return x; }",
      "class C implements BoundWriteCapabilities {}",
      "const c = {} as BoundWriteCapabilities;",
      "const c = {} satisfies BoundWriteCapabilities;",
    ]) {
      expect(rules([...GOOD, file(OTHER, body)]), body).toEqual(["bound-capability-confined"]);
    }
    // A comment, a string and a test file are not code.
    expect(
      rules([
        ...GOOD,
        file(OTHER, '// boundWriteCapabilities\nconst s = "boundWriteCapabilities";'),
      ]),
    ).toEqual([]);
    expect(
      rules([...GOOD, file("packages/gateway/src/ipc/x.test.ts", "d.boundWriteCapabilities;")]),
    ).toEqual([]);
  });

  test("(h3) FAILS when a file other than the settler and the registry names the Kubernetes settler", () => {
    expect(
      rules([
        ...GOOD,
        file("packages/gateway/src/engine/k8s-settle.ts", "export function settleK8sManifest() {}"),
      ]),
    ).toEqual([]);
    expect(
      rules([
        ...GOOD.filter((f) => f.relPath !== REGISTRY),
        file(
          REGISTRY,
          "const caps: BoundWriteCapabilities = { settle: () => settleK8sManifest(x) };",
        ),
      ]),
    ).toEqual([]);
    expect(rules([...GOOD, file(OTHER, "settleK8sManifest({ input, reply });")])).toEqual([
      "bound-capability-confined",
    ]);
    expect(rules([...GOOD, file(OTHER, "// settleK8sManifest")])).toEqual([]);
  });

  test("(h2) FAILS when another method of the executor reads the member or calls a capability", () => {
    for (const body of [
      "private other() { return this.connectors.boundWriteCapabilities; }",
      "private other() { c.settle(1); }",
      "private other() { c.preflight(1); }",
    ]) {
      expect(rules(swap(otherBody(body))), body).toContain("bound-capability-calls");
    }
  });

  test("(h2) FAILS when the settle or the preflight left its phase", () => {
    expect(
      rules(swap(EXECUTOR_GOOD.replace("capabilities.settle(id, ctx)", "undefined"))),
    ).toContain("bound-capability-calls");
    expect(
      rules(swap(EXECUTOR_GOOD.replace("capabilities.preflight(id, input)", "true"))),
    ).toContain("bound-capability-calls");
  });
});

describe("D43 — the unused change set is discarded only by the executor's own step, never after a dispatch (I2 exception)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const EXECUTOR = "packages/gateway/src/engine/executor.ts";
  const LIMITS = "packages/gateway/src/connectors/connector-writes/iac-limits.ts";
  const REGISTRY = "packages/gateway/src/connectors/registry.ts";
  const OTHER = "packages/gateway/src/ipc/other.ts";
  const EXECUTOR_GOOD = [
    "class ToolExecutor {",
    "  private async runGateChecks(action, opts, scope, record, requiresHITL) {",
    "    if (requiresHITL && scope.discardStep !== undefined) {",
    "      if (!isDiscardOf(action, scope.discardStep)) return 1;",
    "      return 2;",
    "    } else if (requiresHITL) {",
    "      return this.resolveHitlApproval(action);",
    "    }",
    "  }",
    "  async execute(planned, opts) {",
    "    let dispatched: boolean | undefined;",
    "    try {",
    "      dispatched = true;",
    "      return await this.connectors.dispatch(x);",
    "    } finally {",
    "      await this.finishScope(action, scope, dispatched);",
    "    }",
    "  }",
    "  private async finishScope(action, scope, dispatched) {",
    "    if (!dispatched) await this.discardUnusedChangeSet(action, scope);",
    "  }",
    "  private async discardUnusedChangeSet(action, scope) {",
    "    await this.gateWithin(d, undefined, { bind: false, discardStep: target });",
    "  }",
    "}",
    "",
  ].join("\n");
  const GOOD = [
    file(EXECUTOR, EXECUTOR_GOOD),
    file(LIMITS, 'export const IAC_DISCARD = { toolId: "iac_cloudformation_changeset_discard" };'),
    file(REGISTRY, "import { IAC_DISCARD } from './x'; const k = IAC_DISCARD.toolId;"),
  ];
  const rules = (files: FileEntry[]): string[] => checkIacDiscard(files).map((v) => v.rule);
  const swap = (contents: string): FileEntry[] =>
    GOOD.map((f) => (f.relPath === EXECUTOR ? file(EXECUTOR, contents) : f));
  const before = (anchor: string, extra: string): string =>
    EXECUTOR_GOOD.replace(anchor, `${extra}\n${anchor}`);

  test("the control: the allowed shape is clean", () => {
    expect(checkIacDiscard(GOOD)).toEqual([]);
  });

  test("(a) FAILS when the discard scope is named outside the executor", () => {
    expect(rules([...GOOD, file(OTHER, "gate(a, undefined, { discardStep: t });")])).toEqual([
      "discard-step-confined",
    ]);
    expect(rules([...GOOD, file(OTHER, "// discardStep")])).toEqual([]);
  });

  test("(c) FAILS on the tool id, the action type or the constant named outside its files", () => {
    for (const body of [
      'const t = "iac_cloudformation_changeset_discard";',
      'const t = "iac.cloudformation.changeset.discard";',
      'const t = "iac_iac_cloudformation_changeset_discard";',
      "IAC_DISCARD.toolId;",
    ]) {
      expect(rules([...GOOD, file(OTHER, body)]), body).toEqual(["discard-name-confined"]);
    }
    expect(rules([...GOOD, file(OTHER, "// iac_cloudformation_changeset_discard")])).toEqual([]);
  });

  test("(c) the action type is spelled in the HITL frozen set; the executor uses the constant", () => {
    const literal = '  "iac.cloudformation.changeset.discard",';
    const frozenSet = "packages/gateway/src/engine/executor/hitl-required.ts";
    expect(rules([...GOOD, file(frozenSet, literal)])).toEqual([]);
    expect(rules([...GOOD, file(frozenSet, "IAC_DISCARD.actionType;")])).toEqual([
      "discard-name-confined",
    ]);
    expect(rules(swap(`${EXECUTOR_GOOD}${literal}\n`))).toEqual(["discard-name-confined"]);
    expect(rules(swap(`${EXECUTOR_GOOD}IAC_DISCARD.actionType;\n`))).toEqual([]);
  });

  test("(b) FAILS when the discard is reachable after a dispatch (dispatched set after it)", () => {
    const late = EXECUTOR_GOOD.replace(
      "      dispatched = true;\n      return await this.connectors.dispatch(x);",
      "      const r = await this.connectors.dispatch(x);\n      dispatched = true;\n      return r;",
    );
    expect(rules(swap(late))).toEqual(["discard-order-pinned"]);
  });

  test("(b) FAILS when the discard no longer depends on !dispatched, or is called a second time", () => {
    expect(rules(swap(EXECUTOR_GOOD.replace("if (!dispatched) await", "await")))).toEqual([
      "discard-order-pinned",
    ]);
    expect(
      rules(
        swap(
          before(
            "  private async finishScope",
            "  private async x() { await this.discardUnusedChangeSet(a, s); }",
          ),
        ),
      ),
    ).toEqual(["discard-order-pinned"]);
  });

  test("(b) FAILS when a second place writes the discard scope or the gate branch lost its guard", () => {
    expect(
      rules(
        swap(
          before(
            "  private async finishScope",
            "  private async y() { await this.gateWithin(d, u, { discardStep: t }); }",
          ),
        ),
      ),
    ).toEqual(["discard-order-pinned"]);
    expect(
      rules(swap(EXECUTOR_GOOD.replace("requiresHITL && scope.discardStep !== undefined", "true"))),
    ).toEqual(["discard-order-pinned"]);
    expect(
      rules(swap(EXECUTOR_GOOD.replace("isDiscardOf(action, scope.discardStep)", "true"))),
    ).toEqual(["discard-order-pinned"]);
  });

  test("(b) FAILS on every other way of writing the discard scope", () => {
    for (const body of [
      "  private async z1(discardStep) { await this.gateWithin(d, u, { bind: false, discardStep }); }",
      "  private async z2(s) { s.discardStep = t; }",
      "  private async z3(s) { Object.assign(s, { discardStep: t }); }",
      '  private async z4(s) { s["discardStep"] = t; }',
      '  private async z5() { await this.gateWithin(d, u, { "discardStep": t }); }',
    ]) {
      expect(rules(swap(before("  private async finishScope", body))), body).toContain(
        "discard-order-pinned",
      );
    }
  });

  test("(b) FAILS when dispatched is ever reset to false or set true a second time", () => {
    expect(
      rules(
        swap(
          EXECUTOR_GOOD.replace("    } finally {", "      dispatched = false;\n    } finally {"),
        ),
      ),
    ).toContain("discard-order-pinned");
    expect(
      rules(
        swap(EXECUTOR_GOOD.replace("    } finally {", "      dispatched = true;\n    } finally {")),
      ),
    ).toContain("discard-order-pinned");
  });

  test("(c) FAILS on IAC_DISCARD spelled as a string key, in either stripped form", () => {
    for (const body of [
      'const k = limits["IAC_DISCARD"];',
      "const k = limits[`IAC_DISCARD`];",
      "const k = IAC_DISCARD;",
    ]) {
      expect(rules([...GOOD, file(OTHER, body)]), body).toEqual(["discard-name-confined"]);
    }
  });

  test("(d) FAILS when another file builds an iac spawn, the profile flag or the ENOSYS program", () => {
    const RUNNER = "packages/gateway/src/connectors/lazy-mesh/iac-runner.ts";
    const PROFILE = "packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-profile.ts";
    expect(
      rules([
        ...GOOD,
        file(RUNNER, "wrapIacServerSpec(a, b, c);"),
        file(PROFILE, "const i = 'com.nimbus.iac-plan';"),
      ]),
    ).toEqual([]);
    for (const body of [
      "wrapIacServerSpec(a, b, c);",
      "const p = { iacProfile: true };",
      "buildIacSeccompFilter();",
      "import { IAC_ENOSYS_SYSCALLS } from './x';",
      "const id = 'com.nimbus.iac-plan.abc';",
    ]) {
      expect(rules([...GOOD, file(OTHER, body)]), body).toEqual(["iac-spawn-confined"]);
    }
    expect(rules([...GOOD, file(OTHER, "// wrapIacServerSpec iacProfile")])).toEqual([]);
  });

  test("(d) FAILS when a second file wraps a kubernetes spawn with the flag or names the kube routing table (D3a)", () => {
    const RUNNER = "packages/gateway/src/connectors/lazy-mesh/iac-runner.ts";
    const PROFILE = "packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-profile.ts";
    expect(
      rules([
        ...GOOD,
        file(
          RUNNER,
          'wrapIacServerSpec(connectorSpawn("kubernetes"), m, c); const t = KUBE_TOOL_PROFILE;',
        ),
        file(PROFILE, 'const i = "com.nimbus.iac-kube.x";'),
      ]),
    ).toEqual([]);
    for (const body of [
      'const s = wrapIacServerSpec({ ...connectorSpawn("kubernetes"), env }, manifest, cwd);',
      "const t = KUBE_TOOL_PROFILE;",
      'const id = "com.nimbus.iac-kube.abc";',
      "const p = { iacProfile: true, id: 'kube' };",
    ]) {
      expect(rules([...GOOD, file(OTHER, body)]), body).toContain("iac-spawn-confined");
    }
    // The listing slot's own wrap (no flag) is not this rule's business.
    expect(
      rules([...GOOD, file(OTHER, 'const s = wrapServerSpec(connectorSpawn("kubernetes"), m);')]),
    ).toEqual([]);
  });
});

describe("D42(i) — the drift check's flag, builder and method stay in their one place (OR-DRIFT-1, I54)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const RUN_ASK = "packages/gateway/src/engine/run-ask.ts";
  const EXECUTOR = "packages/gateway/src/engine/executor.ts";
  const MAIN = "packages/gateway/src/gateway-main.ts";
  const RUNNER = "packages/gateway/src/iac-drift/drift-runner.ts";
  const OTHER = "packages/gateway/src/ipc/other.ts";
  const GOOD = [
    file(
      RUN_ASK,
      "export function buildIacDriftExecutor(p) {\n  return make(p, { driftCheck: true });\n}\n",
    ),
    file(
      EXECUTOR,
      "class T {\n  async checkTerraformDrift(w) {\n    return s({ ...ctx, driftCheck: true });\n  }\n}\n",
    ),
    file(MAIN, "const e = buildIacDriftExecutor(p);"),
    file(RUNNER, "await deps.makeExecutor().checkTerraformDrift(dir);"),
  ];
  const rules = (files: FileEntry[]): string[] => checkDriftCheckConfined(files).map((v) => v.rule);

  test("the control: the allowed shape is clean", () => {
    expect(checkDriftCheckConfined(GOOD)).toEqual([]);
  });

  test("FAILS when the flag is set anywhere else", () => {
    expect(rules([...GOOD, file(OTHER, "build({ driftCheck: true });")])).toEqual([
      "bound-drift-confined",
    ]);
    expect(
      rules(
        GOOD.map((f) =>
          f.relPath === RUN_ASK
            ? file(
                RUN_ASK,
                `${f.contents}export function other() {\n  return { driftCheck: true };\n}\n`,
              )
            : f,
        ),
      ),
    ).toEqual(["bound-drift-confined"]);
  });

  test("FAILS when a later sibling of the drift method sets the flag (each span ends at its own brace)", () => {
    const executor = [
      "class T {",
      "  async checkTerraformDrift(w) {",
      "    return s({ ...ctx, driftCheck: true });",
      "  }",
      "  other() {",
      "    x({ driftCheck: true });",
      "  }",
      "}",
      "",
    ].join("\n");
    expect(rules(GOOD.map((f) => (f.relPath === EXECUTOR ? file(EXECUTOR, executor) : f)))).toEqual(
      ["bound-drift-confined"],
    );
  });

  test("FAILS when the builder is called outside gateway-main, or twice in run-ask", () => {
    expect(rules([...GOOD, file(OTHER, "buildIacDriftExecutor(p);")])).toEqual([
      "bound-drift-confined",
    ]);
    expect(
      rules(
        GOOD.map((f) =>
          f.relPath === RUN_ASK
            ? file(RUN_ASK, `${f.contents}const x = buildIacDriftExecutor(q);\n`)
            : f,
        ),
      ),
    ).toEqual(["bound-drift-confined"]);
  });

  test("FAILS when the method is called outside the drift runner", () => {
    expect(rules([...GOOD, file(OTHER, "exec.checkTerraformDrift(dir);")])).toEqual([
      "bound-drift-confined",
    ]);
  });

  test("comments, strings and test files are not code", () => {
    expect(
      rules([
        ...GOOD,
        file(
          OTHER,
          '// driftCheck: true buildIacDriftExecutor( x.checkTerraformDrift(\nconst s = "driftCheck: true";',
        ),
        file("packages/gateway/src/ipc/x.test.ts", "exec.checkTerraformDrift(dir);"),
      ]),
    ).toEqual([]);
  });

  test("is green on the repo", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(files.some((f) => f.relPath === RUNNER)).toBe(true);
    expect(checkDriftCheckConfined(files)).toEqual([]);
  });
});
