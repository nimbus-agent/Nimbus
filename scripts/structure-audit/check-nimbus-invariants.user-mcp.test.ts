import { describe, expect, test } from "bun:test";
import {
  assertScanIsMeaningful,
  checkUserMcpCallFacts,
  checkUserMcpDoorReach,
  checkWriteDirDeclarationConfined,
  type FileEntry,
  RULE_ANCHORS,
} from "./check-nimbus-invariants.ts";
import { iterateSourceFiles } from "./lib.ts";

describe("D49(g), (h) - the user-MCP call facts and the door's reach into user servers (Phase 28 AD5a, I42)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const GOOD: FileEntry[] = [
    file(
      `${SRC}ipc/capture-rpc.ts`,
      "let userMcpCall: Facts | undefined; const action = { type, userMcpCall };",
    ),
    file(`${SRC}engine/types.ts`, "userMcpCall?: UserMcpCallFacts;"),
    file(`${SRC}engine/executor.ts`, "if (action.userMcpCall !== undefined) {}"),
    file(`${SRC}engine/user-mcp-call-block.ts`, "export const x = (a) => a.userMcpCall;"),
    file(`${SRC}connectors/lazy-mesh/mesh/user-mcp-layer.ts`, "listUserMcpToolDefinitions(id) {}"),
    file(`${SRC}platform/assemble/capture-door-boot.ts`, "mesh.listUserMcpToolDefinitions(id);"),
    file(`${SRC}ipc/connector-rpc.ts`, "mesh.listUserMcpToolDefinitions(id);"),
    file(
      `${SRC}connectors/connector-writes/door-approval-store.ts`,
      "export function removeDoorApprovals() {}",
    ),
    file(`${SRC}ipc/connector-rpc-handlers/model-writes.ts`, "removeDoorApprovals(db, s);"),
    file(`${SRC}ipc/connector-rpc-handlers/removal.ts`, "removeDoorApprovals(db, s);"),
    file(`${SRC}ipc/connector-rpc-handlers/config.ts`, "removeDoorApprovals(db, s);"),
  ];
  const add = (path: string, contents: string): FileEntry[] => [...GOOD, file(path, contents)];
  const swap = (path: string, contents: string): FileEntry[] =>
    GOOD.map((f) => (f.relPath === path ? file(path, contents) : f));

  test("the good set is clean", () => {
    expect(checkUserMcpCallFacts(GOOD)).toEqual([]);
    expect(checkUserMcpDoorReach(GOOD)).toEqual([]);
  });

  test.each([
    `${SRC}ipc/approvals-rpc.ts`,
    `${SRC}engine/run-ask.ts`,
    `${SRC}platform/assemble.ts`,
    `${SRC}mcp-sink/capture-act.ts`,
    `${SRC}engine/proposer-block.ts`,
  ])("(g) the call facts named in %s are refused", (path) => {
    expect(
      checkUserMcpCallFacts(add(path, "const f = action.userMcpCall;")).map((v) => v.rule),
    ).toEqual(["user-mcp-call-facts-confined"]);
  });

  test("(g) the property written in the executor or the renderer is refused, though both may name it", () => {
    for (const path of [`${SRC}engine/executor.ts`, `${SRC}engine/user-mcp-call-block.ts`]) {
      const v = checkUserMcpCallFacts(swap(path, "const a = { userMcpCall: facts };"));
      expect(v.map((x) => x.rule)).toEqual(["user-mcp-call-facts-confined"]);
    }
  });

  test("(g) the shorthand property forms are refused in a file that may only read it, a destructuring read is not", () => {
    for (const path of [`${SRC}engine/executor.ts`, `${SRC}engine/user-mcp-call-block.ts`]) {
      for (const code of [
        "const a = { userMcpCall };",
        "const a = { ...x, userMcpCall };",
        "const a = { type, userMcpCall, payload };",
        "const a = {\n  userMcpCall,\n};",
      ]) {
        expect(
          checkUserMcpCallFacts(swap(path, code)).map((x) => x.rule),
          code,
        ).toEqual(["user-mcp-call-facts-confined"]);
      }
      expect(checkUserMcpCallFacts(swap(path, "const { userMcpCall, ...rest } = action;"))).toEqual(
        [],
      );
      expect(checkUserMcpCallFacts(swap(path, "const { type, userMcpCall } = action;"))).toEqual(
        [],
      );
    }
  });

  test("(g) a member assignment is a write in a file that may only read the property, a comparison is not (review finding 6)", () => {
    for (const path of [`${SRC}engine/executor.ts`, `${SRC}engine/user-mcp-call-block.ts`]) {
      for (const code of [
        "action.userMcpCall = facts;",
        "action.userMcpCall=facts;",
        "planned.userMcpCall  =\n  facts;",
      ]) {
        expect(
          checkUserMcpCallFacts(swap(path, code)).map((x) => x.rule),
          code,
        ).toEqual(["user-mcp-call-facts-confined"]);
      }
      for (const code of [
        "if (action.userMcpCall === undefined) {}",
        "if (action.userMcpCall == null) {}",
        "const f = () => action.userMcpCall;",
      ]) {
        expect(checkUserMcpCallFacts(swap(path, code)), code).toEqual([]);
      }
    }
    // Where the property may be written (the types file, the act wiring), an assignment is allowed.
    expect(
      checkUserMcpCallFacts(swap(`${SRC}ipc/capture-rpc.ts`, "action.userMcpCall = facts;")),
    ).toEqual([]);
  });

  test("(g) a member that is the target of a destructuring assignment is a write, the same member as a value is not (review round 3)", () => {
    for (const path of [`${SRC}engine/executor.ts`, `${SRC}engine/user-mcp-call-block.ts`]) {
      for (const code of [
        "({ userMcpCall: action.userMcpCall } = source);",
        "({ facts: action.userMcpCall, type } = source);",
        "({ a: { b: action.userMcpCall } } = source);",
        "[action.userMcpCall] = pair;",
        "[first, action . userMcpCall\n] = pair;",
        "return [action.userMcpCall] = pair;",
        // A `)` that closes a control header starts a new statement: the bracket is a pattern.
        "if (ready) [action.userMcpCall] = pair;",
        "while (next(a)) [action.userMcpCall] = pair;",
        "for (const p of pairs) [action.userMcpCall] = p;",
        "if (a) x(); else [action.userMcpCall] = pair;",
        "const f = () => [action.userMcpCall] = pair;",
        "{ run(); } [action.userMcpCall] = pair;",
      ]) {
        expect(
          checkUserMcpCallFacts(swap(path, code)).map((x) => x.rule),
          code,
        ).toEqual(["user-mcp-call-facts-confined"]);
      }
      for (const code of [
        "send({ facts: action.userMcpCall });",
        "const list = [action.userMcpCall];",
        "const o = { a: action.userMcpCall, b };",
        "if (ok) { use(action.userMcpCall); }",
        // An element access: the member is a key that is read, whatever is assigned to the slot.
        "slots[select(action.userMcpCall, key)] = value;",
        "slots[action.userMcpCall] = value;",
        "pick(a)[action.userMcpCall] = value;",
        "grid[0][action.userMcpCall] = value;",
        "if (ready) slots[action.userMcpCall] = value;",
        "(await load())[action.userMcpCall] = value;",
      ]) {
        expect(checkUserMcpCallFacts(swap(path, code)), code).toEqual([]);
      }
    }
    expect(
      checkUserMcpCallFacts(
        swap(`${SRC}ipc/capture-rpc.ts`, "({ userMcpCall: action.userMcpCall } = source);"),
      ),
    ).toEqual([]);
  });

  test("(g) a renamed destructuring read is allowed, the same text as an object-literal write is not (review finding 7)", () => {
    for (const path of [`${SRC}engine/executor.ts`, `${SRC}engine/user-mcp-call-block.ts`]) {
      for (const code of [
        "const { userMcpCall: facts } = action;",
        "const { type, userMcpCall: facts, ...rest } = action;",
        "const {\n  userMcpCall: facts,\n} = action;",
        "function f({ userMcpCall: facts } = action) {}",
      ]) {
        expect(checkUserMcpCallFacts(swap(path, code)), code).toEqual([]);
      }
      for (const code of [
        "const a = { userMcpCall: facts };",
        "return { type, userMcpCall: facts, payload };",
        "send({ userMcpCall: facts });",
      ]) {
        expect(
          checkUserMcpCallFacts(swap(path, code)).map((x) => x.rule),
          code,
        ).toEqual(["user-mcp-call-facts-confined"]);
      }
    }
  });

  test("(g) a comment or a string that says userMcpCall is not a violation (the IPC method name)", () => {
    expect(
      checkUserMcpCallFacts(
        add(`${SRC}ipc/lan-rpc.ts`, '// connector.userMcpCall\nconst m = "connector.userMcpCall";'),
      ),
    ).toEqual([]);
  });

  test.each([
    `${SRC}ipc/connector-rpc-handlers/agent-writes.ts`,
    `${SRC}ipc/connector-rpc-handlers/agent-writes-user-mcp.ts`,
    `${SRC}connectors/connector-writes/agent-door-runtime.ts`,
    `${SRC}connectors/connector-writes/agent-door-runtime/describe.ts`,
    `${SRC}connectors/connector-writes/agent-door-runtime/user-mcp-definition.ts`,
    `${SRC}ipc/capture-rpc.ts`,
    `${SRC}engine/run-ask.ts`,
    `${SRC}platform/assemble.ts`,
  ])("(h) the stripped user-MCP lister named in %s is refused", (path) => {
    expect(
      checkUserMcpDoorReach(add(path, "m.listUserMcpToolDefinitions(id);")).map((v) => v.rule),
    ).toEqual(["user-mcp-door-reach-confined"]);
  });

  test.each([
    `${SRC}ipc/capture-rpc.ts`,
    `${SRC}engine/run-ask.ts`,
    `${SRC}mcp-sink/capture-act.ts`,
    `${SRC}ipc/approvals-rpc.ts`,
    `${SRC}connectors/connector-writes/agent-door-describe.ts`,
    `${SRC}connectors/connector-writes/agent-door-runtime.ts`,
    `${SRC}connectors/connector-writes/agent-door-runtime/constants.ts`,
    `${SRC}platform/assemble.ts`,
  ])("(h) the injected user-MCP lister named in %s is refused", (path) => {
    expect(
      checkUserMcpDoorReach(add(path, "await deps.listUserMcpDefinitions?.(id);")).map(
        (v) => v.rule,
      ),
    ).toEqual(["user-mcp-door-reach-confined"]);
  });

  test.each([
    `${SRC}connectors/connector-writes/agent-door-runtime/describe.ts`,
    `${SRC}connectors/connector-writes/agent-door-runtime/types.ts`,
    `${SRC}connectors/connector-writes/agent-door-runtime/user-mcp-definition.ts`,
    `${SRC}ipc/connector-rpc-handlers/agent-writes.ts`,
    `${SRC}ipc/connector-rpc-handlers/agent-writes-user-mcp.ts`,
    `${SRC}ipc/connector-rpc-handlers/model-writes.ts`,
    `${SRC}ipc/connector-rpc.ts`,
    `${SRC}platform/assemble/capture-door-boot.ts`,
  ])("(h) the injected user-MCP lister may be named in %s", (path) => {
    expect(checkUserMcpDoorReach(add(path, "await deps.listUserMcpDefinitions?.(id);"))).toEqual(
      [],
    );
  });

  test.each([
    `${SRC}ipc/capture-rpc.ts`,
    `${SRC}ipc/connector-rpc-handlers/agent-writes.ts`,
    `${SRC}ipc/connector-rpc-handlers/agent-writes-user-mcp.ts`,
    `${SRC}connectors/connector-writes/agent-door-runtime.ts`,
    `${SRC}platform/assemble.ts`,
  ])("(h) the door-approval delete named in %s is refused", (path) => {
    expect(
      checkUserMcpDoorReach(add(path, "removeDoorApprovals(db, s);")).map((v) => v.rule),
    ).toEqual(["user-mcp-door-reach-confined"]);
  });

  test("the real repository satisfies (g) and (h)", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles()) {
      files.push({ relPath: f.relPath, contents: f.contents });
    }
    expect(checkUserMcpCallFacts(files)).toEqual([]);
    expect(checkUserMcpDoorReach(files)).toEqual([]);
    expect(assertScanIsMeaningful(files)).toEqual([]);
  });
});

describe("D10 user-write - a write-directory declaration is confined to the policy wire (Phase 28 AD5b-1, I15)", () => {
  const SRC = "packages/gateway/src/";
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const ALLOWED = [
    `${SRC}extensions/manifest.ts`,
    `${SRC}platform/sandbox/sandbox-policy.ts`,
    `${SRC}platform/sandbox/canonical-path.ts`,
    `${SRC}platform/sandbox/write-grant-check.ts`,
    `${SRC}connectors/lazy-mesh/user-mcp-write-grant.ts`,
  ];
  const USE = "const d = policy.canonicalWriteDirs ?? [];";

  test("the files that declare, carry and check the field, and the ONE builder, may name it", () => {
    expect(checkWriteDirDeclarationConfined(ALLOWED.map((p) => file(p, USE)))).toEqual([]);
  });

  test("no other connectors, ipc, engine or sandbox file may name it", () => {
    for (const path of [
      `${SRC}connectors/lazy-mesh/user-mcp.ts`,
      `${SRC}connectors/lazy-mesh/user-mcp-write-deps.ts`,
      `${SRC}connectors/lazy-mesh/mesh.ts`,
      `${SRC}connectors/lazy-mesh/wrap-server-spec.ts`,
      `${SRC}ipc/connector-rpc-handlers/config.ts`,
      `${SRC}engine/executor.ts`,
      `${SRC}platform/sandbox/darwin.ts`,
      `${SRC}platform/sandbox/win32-argv.ts`,
      `${SRC}platform/sandbox/linux.ts`,
      `${SRC}platform/sandbox/sandbox-wrapper.ts`,
    ]) {
      const v = checkWriteDirDeclarationConfined([file(path, USE)]);
      expect(
        v.map((x) => [x.rule, x.file, x.line]),
        path,
      ).toEqual([["D10-user-write", path, 1]]);
    }
  });

  test("an object-literal key and a string spelling are both violations", () => {
    const path = `${SRC}connectors/lazy-mesh/user-mcp.ts`;
    expect(
      checkWriteDirDeclarationConfined([file(path, "return { canonicalWriteDirs: dirs };")]),
    ).toHaveLength(1);
    expect(
      checkWriteDirDeclarationConfined([file(path, 'const k = "canonicalWriteDirs";')]),
    ).toHaveLength(1);
  });

  test("a comment, a test file and a file outside the gateway source are not violations", () => {
    expect(
      checkWriteDirDeclarationConfined([
        file(`${SRC}connectors/lazy-mesh/user-mcp.ts`, "// canonicalWriteDirs comes in AD5b-2"),
        file(`${SRC}connectors/lazy-mesh/user-mcp.test.ts`, USE),
        file("packages/cli/src/commands/connector-user-mcp.ts", USE),
        file(`${SRC}platform/sandbox/canonicalWriteDirsLike.ts`, "const canonicalWriteDirsX = 1;"),
      ]),
    ).toEqual([]);
  });

  test("the rule's anchor is a file it reads", () => {
    expect(RULE_ANCHORS).toContain(`${SRC}platform/sandbox/write-grant-check.ts`);
  });
});
