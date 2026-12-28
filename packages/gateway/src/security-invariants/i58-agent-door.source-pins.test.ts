import { describe, expect, test } from "bun:test";
import { stripComments, stripStringLiterals } from "../../../../scripts/structure-audit/lib.ts";
import { grepRepo, read, readDirFiles } from "../../test/helpers/security-invariants.ts";

describe("Phase 28 AD3a-1 - the agent door's approval list (the owner's enable, status and store)", () => {
  test("AD3a-1: the dispatcher wraps the consent in humanOnlyConsent for the enables a person must answer, before the executor is built", async () => {
    const file = "packages/gateway/src/ipc/server/dispatchers/platform-rpcs.ts";
    const rawSrc = stripComments(await read(file));
    const src = stripStringLiterals(rawSrc);
    const fn = rawSrc.slice(rawSrc.indexOf("export async function tryDispatchConnectorRpc("));
    const body = fn.slice(0, fn.indexOf("\nexport "));
    const iCond = body.indexOf('method === "connector.writesEnable"');
    const iDoor = body.indexOf("enableNeedsPerson(asRecord(params))");
    expect(rawSrc).toMatch(
      /function enableNeedsPerson\([^)]*\): boolean \{\s*if \(params\?\.\["door"\] === "agent"\) return true;/,
    );
    const iWrap = body.indexOf("humanOnlyConsent(");
    const iExec = body.indexOf("new ToolExecutor(");
    expect(iCond).toBeGreaterThan(-1);
    expect(iDoor).toBeGreaterThan(iCond);
    expect(iWrap).toBeGreaterThan(iDoor);
    expect(iExec).toBeGreaterThan(iWrap);
    // the connection's kind is the connection's, never a param
    expect(body).toMatch(/clientKind:\s*ctx\.getClientKind\(clientId\)/);
    expect(src).toContain("humanOnlyConsent");
  });

  test("AD3a-1: handleAgentWritesEnable checks the caller, then lists once, then asks the owner, then writes in one transaction", async () => {
    const src = stripComments(
      await read("packages/gateway/src/ipc/connector-rpc-handlers/agent-writes.ts"),
    );
    const start = src.indexOf("export async function handleAgentWritesEnable(");
    const body = src.slice(start, src.indexOf("\n}\n", start));
    const order = [
      "requireAgentEnableCaller(",
      "parseWave(",
      "requireEligibleService(",
      "refuseScopeParams(",
      "requireAgentPolicy(",
      "deps.listServerTools",
      "agentApprovableRows(",
      "requireOwnerApproval(",
      "dbTransaction(deps.db",
      "raiseWriteEnablementWave(",
      "replaceDoorApprovals(",
    ].map((m) => body.indexOf(m));
    for (const i of order) expect(i).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(body.match(/deps\.listServerTools/g)).toHaveLength(1);
    // the gate is reached only inside requireOwnerApproval, and is the type the frozen set holds
    expect(src).toContain('executor.gate({ type: "connector.writes.enable", payload })');
  });

  test("AD3a-1: the approval table is named only by its store and its DDL file in production source", async () => {
    const files = await grepRepo(/connector_write_door_approval/);
    expect(files).toEqual([
      "packages/gateway/src/connectors/connector-writes/door-approval-store.ts",
      "packages/gateway/src/index/agent-door-v97-sql.ts",
    ]);
  });

  test("AD3a-1: no connector.writes* method is renderer-callable, and the three stay off the LAN", async () => {
    const rust = await read("packages/ui/src-tauri/src/gateway_bridge.rs");
    const listed = rust
      .split("\n")
      .filter((l) => !/^\s*\/\//.test(l) && !/assert!|fn |#\[/.test(l))
      .filter((l) => l.includes('"connector.writes'));
    expect(listed).toEqual([]);
    // Behaviour, not text: enable and disable also sit in WRITE_METHODS, so a source match would pass
    // after one left FORBIDDEN_OVER_LAN. A peer WITH write permission must still be refused outright.
    const { checkLanMethodAllowed, LanError } = await import("../ipc/lan-rpc.ts");
    for (const m of [
      "connector.writesEnable",
      "connector.writesDisable",
      "connector.writesStatus",
    ]) {
      const call = () => checkLanMethodAllowed(m, { peerId: "peer:x", writeAllowed: true });
      expect(call, m).toThrow(LanError);
      expect(call, m).toThrow(/ERR_METHOD_NOT_ALLOWED/);
    }
  });

  test("AD3a-2a: the capture gate and the act path never name the approval store; the list reaches them only by injection (D32(f))", async () => {
    for (const rel of [
      "packages/gateway/src/mcp-sink/capture-gate.ts",
      "packages/gateway/src/mcp-sink/capture-act.ts",
      "packages/gateway/src/mcp-sink/capture-types.ts",
      "packages/gateway/src/mcp-sink/capture-store.ts",
    ]) {
      const src = stripComments(await read(rel));
      expect(src, rel).not.toMatch(/door-approval-store|listDoorApprovals|getDoorApproval/);
    }
    // `mcp-sink/` imports nothing from `connectors/`: the verdict, the refusal and the definition
    // check are injected functions.
    for (const rel of [
      "packages/gateway/src/mcp-sink/capture-gate.ts",
      "packages/gateway/src/mcp-sink/capture-act.ts",
      "packages/gateway/src/mcp-sink/capture-types.ts",
    ]) {
      expect(stripComments(await read(rel)), rel).not.toMatch(/from "(?:\.\.\/)+connectors\//);
    }
  });
});

describe("I58 - an outside agent proposes only what the owner approved for agents by name, re-derived at submit, at approval and after the owner's answer", () => {
  test("the wiring: the capture door's boot builds the agent door over the live policy, injects its verdict, refusal, definition check and accepted types into the capture gate and its definition check into the act wiring", async () => {
    const a = stripComments(
      await read("packages/gateway/src/platform/assemble/capture-door-boot.ts"),
    );
    for (const needle of [
      "const agentDoor = createAgentDoor({",
      "classifyAction: agentDoor.verdict,",
      "actionDestinationRefusal: agentDoor.refusal,",
      "verifyActionDefinition: agentDoor.verifyDefinition,",
      "listProposableActionTypes: agentDoor.acceptedTypes,",
      "verifyDefinition: agentDoor.verifyDefinition,",
      "actions: agentDoor.describe",
      "listServerTools: async (service) => agentDoorMesh.current?.listFirstPartyServerTools(service),",
      "agentDoorMesh.current = connectorMesh;",
    ]) {
      expect(a, needle).toContain(needle);
    }
    // The listing holder starts unbound (fail closed) and is built before the gate that uses it.
    expect(a).toMatch(/agentDoorMesh:[^=]*= \{\s*current: undefined,\s*\};/);
    const holder = a.indexOf("const agentDoorMesh");
    const door = a.indexOf("const agentDoor = createAgentDoor({");
    const gate = a.indexOf("const captureGate: CaptureGateDeps = {");
    expect(holder).toBeGreaterThan(0);
    expect(door).toBeGreaterThan(holder);
    expect(gate).toBeGreaterThan(door);
    // Bound in one place, by the method the gateway's start calls once the mesh exists.
    expect(a.match(/agentDoorMesh\.current = /g)).toHaveLength(1);
    expect(a).toMatch(
      /bindMesh: \(connectorMesh\) => \{\s*agentDoorMesh\.current = connectorMesh;\s*\},/,
    );
    // The earlier table is gone (static D49(a)).
    expect(a).not.toMatch(
      /classifyActionType|ACTION_PROPOSABILITY|PROPOSABLE_WRITE_TOOLS|createActionDestinationRefusal/,
    );
  });

  test("the wiring: assemble builds the capture door before the mesh and binds the mesh to it right after", async () => {
    const a = stripComments(await read("packages/gateway/src/platform/assemble.ts"));
    const built = a.indexOf("const captureDoor = createCaptureDoor({");
    const mesh = a.indexOf("} = await createSchedulerWithMesh({");
    const bind = a.indexOf("captureDoor.bindMesh(connectorMesh);");
    const wired = a.indexOf("captureDoor.wireIpc(ipcOpts, { connectorMesh, policyHitl });");
    const server = a.indexOf("const ipc = createIpcServer(ipcOpts);");
    const told = a.indexOf("captureDoor.bindIpc(ipc);");
    expect(built).toBeGreaterThan(0);
    expect([mesh, bind, wired, server, told].sort((x, y) => x - y)).toEqual([
      mesh,
      bind,
      wired,
      server,
      told,
    ]);
    expect(mesh).toBeGreaterThan(built);
    // Nothing starts between the mesh and its binding.
    expect(a.slice(a.indexOf("\n  });", mesh), bind).trim()).toBe("});");
  });

  test("the order of the three check points on the real files (static D49(e))", async () => {
    const at = (s: string, ...needles: string[]) => {
      const idx = needles.map((n) => s.indexOf(n));
      expect(
        idx.every((i) => i >= 0),
        needles.join(" < "),
      ).toBe(true);
      expect([...idx].sort((x, y) => x - y)).toEqual(idx);
    };
    const gate = stripComments(await read("packages/gateway/src/mcp-sink/capture-gate.ts"));
    const submit = gate.slice(gate.indexOf("export async function submitCapture("));
    at(
      submit,
      "deps.classifyAction?.(v.payload.actionType)",
      "requireDestinationAllowed(ctx, v, basis)",
      "await requireDefinitionVerified(ctx, v, basis)",
      "writeSubmittedCapture(ctx, v, cap, now, basis)",
    );
    const act = stripComments(await read("packages/gateway/src/mcp-sink/capture-act.ts"));
    const accept = act.slice(act.indexOf("export async function acceptAction("));
    at(
      accept,
      "requireVerdictAtApproval(deps, stored.actionType)",
      "actionDestinationVerdict(deps, stored.actionType, stored.input, basis)",
      "await requireDefinitionAtApproval(deps, stored.actionType, basis)",
      "deps.store.claimAction(",
    );
    const rpc = stripComments(await read("packages/gateway/src/ipc/capture-rpc.ts"));
    const build = rpc.slice(rpc.indexOf("export function buildActDeps("));
    at(build, "const channel =", "vetoingConsent(", "buildAgentWriteExecutor({");
    expect(build).toMatch(/consentCoordinator: channel,/);
    // The veto covers every proposal (the only basis is `approved`, AD3b): a proposal with no
    // approved basis or no door runtime is refused before the executor is built. The check
    // receives what the prompt showed.
    expect(build).toMatch(/provenance\.basis !== "approved" \|\| door === undefined/);
    expect(build).toMatch(/door !== undefined\s*\? vetoingConsent\(/);
    expect(build).toMatch(/door\.verifyDefinition\(actionType, provenance\.createdAt, shown\)/);
    // Its one user is the act deps (the wrapper lives in ipc/consent.ts for static D41(a)).
    const users = (await grepRepo(/\bvetoingConsent\b/)).filter(
      (p) => !p.endsWith("/ipc/consent.ts"),
    );
    expect(users).toEqual(["packages/gateway/src/ipc/capture-rpc.ts"]);
  });

  test("the earlier proposability table, the act door's own refusal and the legacy basis exist in no production file (static D49(a))", async () => {
    const names =
      /\b(?:ACTION_PROPOSABILITY|classifyActionType|proposableWriteTool|PROPOSABLE_WRITE_TOOLS|actDoorRefusal|isLegacyBasis|agentDoorLegacy|legacyActionTypesSince|legacy_unapproved|legacy_mail_send|legacy_user_mcp)\b/;
    const files: string[] = [];
    for (const rel of await grepRepo(names)) {
      if (rel.endsWith(".test.ts") || rel.endsWith(".test-helpers.ts")) continue;
      if (rel.startsWith("scripts/") || rel.startsWith("docs/")) continue;
      if (names.test(stripComments(await read(rel)))) files.push(rel);
    }
    expect(files).toEqual([]);
    expect(
      await grepRepo(/AGENT_DOOR_NOT_ENFORCED_NOTICE|takes effect in a later release/),
    ).toEqual([]);
  });
});

describe("AD1 — the agent origin is read through one helper, and the two outside origins cannot drift", () => {
  test("no production gateway file compares an action's origin to a string literal, except the helper and the standing-rule check", async () => {
    const files = await readDirFiles("packages/gateway/src");
    const allowed = new Set(["engine/outside-origin.ts"]);
    const hits = files
      .filter((f) => !allowed.has(f.rel))
      .filter((f) => /\.origin\s*[!=]==?\s*["'](model|agent)["']/.test(f.contents))
      .map((f) => f.rel);
    expect(hits).toEqual([]);
    // The helper itself is where the two literals live, and the standing-rule check refuses any origin.
    const helper = await read("packages/gateway/src/engine/outside-origin.ts");
    expect(helper).toContain('return action.origin === "model";');
    expect(helper).toContain('return action.origin === "agent";');
    expect(helper).toContain("return isModelOrigin(action) || isAgentOrigin(action);");
    const standing = await read("packages/gateway/src/engine/standing-rule-step.ts");
    expect(standing).toContain("if (action.origin !== undefined) return undefined;");
  });

  test("the delegation fallback, the before-state runner and the Wave 4 guard all consult isOutsideOrigin", async () => {
    const exec = await read("packages/gateway/src/engine/executor.ts");
    expect(exec).toContain('if (isOutsideOrigin(action)) return "fallback";');
    const bs = await read("packages/gateway/src/engine/before-state.ts");
    expect(bs).toContain("if (isOutsideOrigin(action) && rows.some(");
    expect(bs).toContain("!isOutsideOrigin(action) && options.readsEveryOrigin !== true");
  });
});
