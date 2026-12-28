import { describe, expect, test } from "bun:test";
import {
  assertScanIsMeaningful,
  checkAgentDoorCheckOrder,
  checkAgentDoorWindowRetired,
  checkAgentOriginWriter,
  checkDoorApprovalConfinement,
  checkOriginComparison,
  type FileEntry,
  type Violation,
} from "./check-nimbus-invariants.ts";
import { iterateSourceFiles } from "./lib.ts";

describe("D49(b) - the connector_write_door_approval table is named only by its store and its DDL", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const STORE = `${SRC}connectors/connector-writes/door-approval-store.ts`;
  const DDL = `${SRC}index/agent-door-v97-sql.ts`;
  const GOOD: FileEntry[] = [
    file(STORE, "SELECT * FROM connector_write_door_approval WHERE door = ?"),
    file(DDL, "CREATE TABLE IF NOT EXISTS connector_write_door_approval ("),
  ];
  const rules = (files: FileEntry[]): string[] =>
    checkDoorApprovalConfinement(files).map((v) => v.rule);

  test("the store and the DDL file are clean", () => {
    expect(checkDoorApprovalConfinement(GOOD)).toEqual([]);
  });

  test.each([
    ["FROM", "SELECT 1 FROM connector_write_door_approval"],
    ["INTO", "INSERT INTO connector_write_door_approval (a) VALUES (1)"],
    ["UPDATE", "UPDATE connector_write_door_approval SET suspended_at = NULL"],
    ["JOIN", "SELECT 1 FROM x JOIN connector_write_door_approval d ON d.service = x.s"],
    ["a quoted name", 'SELECT 1 FROM "connector_write_door_approval"'],
    ["a schema-qualified name", "DELETE FROM main.connector_write_door_approval"],
  ])("%s is refused from any other file", (_n, sql) => {
    for (const path of [
      `${SRC}ipc/connector-rpc-handlers/agent-writes.ts`,
      `${SRC}mcp-sink/capture-store.ts`,
      `${SRC}connectors/connector-writes/agent-door.ts`,
      `${SRC}brand-new.ts`,
    ]) {
      expect(rules([...GOOD, file(path, sql)]), path).toEqual(["door-approval-confined"]);
    }
  });

  test("a comment naming the table, a test file and a look-alike are clean", () => {
    expect(
      rules([
        ...GOOD,
        file(`${SRC}x.ts`, "// FROM connector_write_door_approval\nconst a = 1;"),
        file(`${SRC}x.test.ts`, "FROM connector_write_door_approval"),
        file(`${SRC}y.ts`, "SELECT 1 FROM connector_write_door_approval_log"),
      ]),
    ).toEqual([]);
  });

  test("the real repository satisfies the rule and every anchor is scanned", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles()) {
      files.push({ relPath: f.relPath, contents: f.contents });
    }
    expect(checkDoorApprovalConfinement(files)).toEqual([]);
    expect(assertScanIsMeaningful(files)).toEqual([]);
  });
});

describe("D49(a), (c)-(e) - the agent door's enforcement sites (Phase 28 AD3a-2a, I58)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const RPC = `${SRC}ipc/capture-rpc.ts`;
  const ACT = `${SRC}mcp-sink/capture-act.ts`;
  const GATE = `${SRC}mcp-sink/capture-gate.ts`;
  const RUNTIME = `${SRC}connectors/connector-writes/agent-door-runtime.ts`;
  const DOOR_BOOT = `${SRC}platform/assemble/capture-door-boot.ts`;

  const CHANNEL = `      const channel =
        provenance.basis === "approved"
          ? vetoingConsent(coordinator, recheck, onVeto)
          : coordinator;
`;
  const EXECUTOR = `      const executor = buildAgentWriteExecutor({ clientId, consentCoordinator: channel, audit: w.audit });
`;
  const goodRpc = (
    middle: string,
  ): string => `export function buildActDeps(w, coordinator, clientId) {
  return {
    async execute(actionType, input, provenance) {
${middle}      const action = { type: actionType, origin: "agent", proposer: agentProposerOf(provenance) };
      return executor.execute(action);
    },
  };
}`;
  const GOOD_RPC = goodRpc(CHANNEL + EXECUTOR);
  const AFTER_VERDICT = "  await requireDefinitionAtApproval(deps, stored.actionType, basis);\n";
  const CLAIM = "  const won = deps.store.claimAction(row.id, claimAt);\n";
  const goodAct = (middle: string): string => `function requireVerdictAtApproval(deps, actionType) {
  const verdict = deps.classifyAction?.(actionType);
  return verdict;
}
async function requireDefinitionAtApproval(deps, actionType, basis) {
  await deps.verifyActionDefinition?.(actionType);
}
export async function acceptAction(deps, caller, row, act) {
  const basis = requireVerdictAtApproval(deps, stored.actionType);
${middle}  return won;
}`;
  const GOOD_ACT = goodAct(AFTER_VERDICT + CLAIM);
  const goodGate = (
    middle: string,
  ): string => `async function requireDefinitionVerified(ctx, v, basis) {
  await ctx.deps.verifyActionDefinition?.(v.payload.actionType);
}
export async function submitCapture(deps, caller, input): Promise<{ id: string }> {
  const basis = deps.classifyAction?.(v.payload.actionType);
${middle}}`;
  const DEFINITION = "  await requireDefinitionVerified(ctx, v, basis);\n";
  const WRITE = "  const written = writeSubmittedCapture(ctx, v, cap, now, basis);\n";
  const GOOD_GATE = goodGate(`${DEFINITION}${WRITE}  return written;\n`);
  const GOOD: FileEntry[] = [
    file(RPC, GOOD_RPC),
    file(ACT, GOOD_ACT),
    file(GATE, GOOD_GATE),
    file(RUNTIME, "export function createAgentDoor() {}"),
    file(DOOR_BOOT, "const d = createAgentDoor({});"),
    file(`${SRC}engine/outside-origin.ts`, 'return action.origin === "agent";'),
    file(`${SRC}engine/types.ts`, "proposer?: AgentProposer;"),
  ];
  const rules = (fn: (f: FileEntry[]) => Violation[], files: FileEntry[]): string[] =>
    fn(files).map((v) => v.rule);
  const swap = (path: string, contents: string): FileEntry[] =>
    GOOD.map((f) => (f.relPath === path ? file(path, contents) : f));
  const add = (path: string, contents: string): FileEntry[] => [...GOOD, file(path, contents)];

  test("the good set is clean under every clause", () => {
    for (const fn of [
      checkAgentDoorWindowRetired,
      checkAgentOriginWriter,
      checkOriginComparison,
      checkAgentDoorCheckOrder,
    ]) {
      expect(fn(GOOD)).toEqual([]);
    }
  });

  test.each([
    [`${SRC}ipc/approvals-rpc.ts`, "const v = classifyActionType(t, ctx);"],
    [`${SRC}ipc/approvals-rpc.ts`, "const v = ACTION_PROPOSABILITY[t];"],
    [`${SRC}ipc/other.ts`, "const tool = proposableWriteTool(t);"],
    [`${SRC}mcp-sink/capture-gate.ts`, "const t = PROPOSABLE_WRITE_TOOLS;"],
    [`${SRC}platform/other.ts`, "import { classifyActionType as c } from './x';"],
    [`${SRC}connectors/connector-writes/agent-door-runtime.ts`, "const t = ACTION_PROPOSABILITY;"],
    [`${SRC}ipc/other.ts`, "const r = actDoorRefusal(t, i, c);"],
    [`${SRC}mcp-sink/capture-store.ts`, "const n = legacyActionTypesSince(1);"],
    [`${SRC}mcp-sink/capture-types.ts`, "const l = isLegacyBasis(b);"],
    [`${SRC}connectors/connector-writes/agent-door.ts`, 'const v = { basis: "legacy_mail_send" };'],
    [`${SRC}ipc/capture-rpc.ts`, "if (basis === 'legacy_unapproved') return;"],
    [`${SRC}mcp-sink/capture-gate.ts`, "const b = `legacy_user_mcp`;"],
    [`${SRC}ipc/other.ts`, 'const r = "actDoorRefusal";'],
  ])("(a) the retired deprecation-window name in %s is refused", (path, code) => {
    expect(rules(checkAgentDoorWindowRetired, add(path, code))).toEqual([
      "agent-door-window-names-absent",
    ]);
  });

  test.each(["ipc/other.ts", "platform/assemble.ts"])(
    "(a) createAgentDoor in a third file is refused: %s",
    (path) => {
      expect(
        rules(checkAgentDoorWindowRetired, add(`${SRC}${path}`, "createAgentDoor(d);")),
      ).toEqual(["agent-door-built-once"]);
    },
  );

  test("(a) comments, test files and test helpers stay clean", () => {
    expect(
      checkAgentDoorWindowRetired([
        ...GOOD,
        file(`${SRC}x.ts`, "// classifyActionType createAgentDoor\nconst a = 1;"),
        file(`${SRC}x.test.ts`, "classifyActionType(t)"),
        file(`${SRC}ipc/y.test-helpers.ts`, "proposableWriteTool(t)"),
      ]),
    ).toEqual([]);
  });

  test.each([
    [`${SRC}ipc/approvals-rpc.ts`, 'const a = { type, origin: "agent" };'],
    [`${SRC}mcp-sink/capture-act.ts`, "const a = { proposer: { door: 1 } };"],
    [`${SRC}ipc/approvals-rpc.ts`, "const a = { proposer: p };"],
  ])("(c) %s writing the agent origin or a proposer is refused", (path, code) => {
    expect(rules(checkAgentOriginWriter, add(path, code))).toEqual(["agent-origin-written-once"]);
  });

  test("(c) a comment naming them stays clean", () => {
    expect(
      checkAgentOriginWriter(add(`${SRC}x.ts`, '// origin: "agent", proposer: p\nconst a = 1;')),
    ).toEqual([]);
  });

  test.each([
    'if (action.origin === "agent") return;',
    "if (a.origin !== 'model') return;",
    'if ("agent" === action.origin) return;',
  ])("(d) %s outside outside-origin.ts is refused", (code) => {
    expect(rules(checkOriginComparison, add(`${SRC}connectors/registry.ts`, code))).toEqual([
      "origin-compared-once",
    ]);
  });

  test("(d) a comparison that is not an origin literal stays clean", () => {
    expect(
      checkOriginComparison(add(`${SRC}x.ts`, 'if (typeof g.origin === "string") return;')),
    ).toEqual([]);
  });

  test("(e) the executor built BEFORE the vetoing channel is refused", () => {
    expect(
      rules(checkAgentDoorCheckOrder, swap(RPC, goodRpc(EXECUTOR + CHANNEL))).length,
    ).toBeGreaterThan(0);
  });

  test("(e) an executor handed the plain coordinator is refused", () => {
    expect(
      rules(
        checkAgentDoorCheckOrder,
        swap(
          RPC,
          goodRpc(
            CHANNEL +
              EXECUTOR.replace("consentCoordinator: channel", "consentCoordinator: coordinator"),
          ),
        ),
      ),
    ).toEqual(["agent-door-check-order"]);
  });

  test("(e) a channel not built with vetoingConsent is refused", () => {
    expect(
      rules(
        checkAgentDoorCheckOrder,
        swap(RPC, goodRpc(CHANNEL.replace("vetoingConsent(", "wrapConsent(") + EXECUTOR)),
      ),
    ).toEqual(["agent-door-check-order"]);
  });

  test("(e) a vetoingConsent( call that is not the channel's initializer is refused", () => {
    expect(
      rules(
        checkAgentDoorCheckOrder,
        swap(
          RPC,
          goodRpc(
            "      const channel = coordinator;\n      vetoingConsent(coordinator, recheck, onVeto);\n" +
              EXECUTOR,
          ),
        ),
      ),
    ).toEqual(["agent-door-check-order"]);
  });

  test("(e) a vetoing wrapper inside a conditional initializer is clean", () => {
    expect(
      rules(
        checkAgentDoorCheckOrder,
        swap(
          RPC,
          goodRpc(
            `      const channel =
        provenance.basis === 1 && door !== undefined
          ? vetoingConsent(coordinator, async () => { return 1; }, (r) => { v = r; })
          : coordinator;
${EXECUTOR}`,
          ),
        ),
      ),
    ).toEqual([]);
  });

  test("(e) a definition helper that keeps a reference to the injected check but drops the call is refused", () => {
    expect(
      rules(
        checkAgentDoorCheckOrder,
        swap(
          ACT,
          GOOD_ACT.replace(
            "await deps.verifyActionDefinition?.(actionType);",
            `const verify = deps.verifyActionDefinition;
  return verify;`,
          ),
        ),
      ),
    ).toEqual(["agent-door-check-order"]);
    expect(
      rules(
        checkAgentDoorCheckOrder,
        swap(
          GATE,
          GOOD_GATE.replace(
            "await ctx.deps.verifyActionDefinition?.(v.payload.actionType);",
            `const verify = ctx.deps.verifyActionDefinition;
  return verify;`,
          ),
        ),
      ),
    ).toEqual(["agent-door-check-order"]);
  });

  test("(e) an aliased call of the injected check is clean", () => {
    expect(
      rules(
        checkAgentDoorCheckOrder,
        swap(
          GATE,
          GOOD_GATE.replace(
            "await ctx.deps.verifyActionDefinition?.(v.payload.actionType);",
            `const verify = ctx.deps.verifyActionDefinition;
  await verify?.(v.payload.actionType);`,
          ),
        ),
      ),
    ).toEqual([]);
  });

  test("(e) claimAction before the definition step at approval is refused", () => {
    expect(rules(checkAgentDoorCheckOrder, swap(ACT, goodAct(CLAIM + AFTER_VERDICT)))).toEqual([
      "agent-door-check-order",
    ]);
  });

  test("(e) a missing definition step at approval is refused", () => {
    expect(rules(checkAgentDoorCheckOrder, swap(ACT, goodAct(CLAIM)))).toEqual([
      "agent-door-check-order",
    ]);
  });

  test("(e) a verdict step that no longer reads the injected verdict is refused", () => {
    expect(
      rules(
        checkAgentDoorCheckOrder,
        swap(ACT, GOOD_ACT.replace("deps.classifyAction?.(actionType)", "undefined")),
      ),
    ).toEqual(["agent-door-check-order"]);
  });

  test("(e) a definition helper that no longer reads the injected check is refused", () => {
    expect(
      rules(
        checkAgentDoorCheckOrder,
        swap(ACT, GOOD_ACT.replace("deps.verifyActionDefinition?.(actionType)", "true")),
      ),
    ).toEqual(["agent-door-check-order"]);
    expect(
      rules(
        checkAgentDoorCheckOrder,
        swap(GATE, GOOD_GATE.replace("ctx.deps.verifyActionDefinition?.(", "ctx.other?.(")),
      ),
    ).toEqual(["agent-door-check-order"]);
  });

  test("(e) at submit, the write before the definition step is refused", () => {
    expect(
      rules(
        checkAgentDoorCheckOrder,
        swap(GATE, goodGate(`${WRITE}${DEFINITION}  return written;\n`)),
      ),
    ).toEqual(["agent-door-check-order"]);
  });

  test("(e) at submit, no verdict before the write is refused", () => {
    expect(
      rules(
        checkAgentDoorCheckOrder,
        swap(GATE, GOOD_GATE.replace("deps.classifyAction?.(v.payload.actionType)", "undefined")),
      ),
    ).toEqual(["agent-door-check-order"]);
  });

  test("(e) a missing site or file fails closed", () => {
    expect(checkAgentDoorCheckOrder(GOOD.filter((f) => f.relPath !== GATE))).toHaveLength(1);
    expect(rules(checkAgentDoorCheckOrder, swap(GATE, "export const x = 1;"))).toEqual([
      "agent-door-check-order",
    ]);
  });

  test("the real repository satisfies every clause", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles()) {
      files.push({ relPath: f.relPath, contents: f.contents });
    }
    expect(checkAgentDoorWindowRetired(files)).toEqual([]);
    expect(checkAgentOriginWriter(files)).toEqual([]);
    expect(checkOriginComparison(files)).toEqual([]);
    expect(checkAgentDoorCheckOrder(files)).toEqual([]);
    expect(assertScanIsMeaningful(files)).toEqual([]);
  });
});
