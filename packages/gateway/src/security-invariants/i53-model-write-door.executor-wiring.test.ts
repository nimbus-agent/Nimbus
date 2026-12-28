import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read, readSplitModule } from "../../test/helpers/security-invariants.ts";

describe("I53 — a first-party connector write reaches the model only through the owner-turn door", () => {
  // Wiring pins read the real sources; behaviour is driven through the REAL door builder with a
  // recording executor. The end-to-end prompt-injection proof (real runAsk, real ToolExecutor, an
  // active in-scope delegate) is `engine/connector-write-injection.test.ts`.

  test("the door's executor is built with NO delegation (the first layer)", async () => {
    const src = stripComments(await read("packages/gateway/src/engine/run-ask.ts"));
    // Phase 28 AD1: the model door and the MCP act door are one-line calls of ONE private maker,
    // `newDoorExecutor`, which holds the (absent) delegation and the runner.
    const at = src.indexOf("function newDoorExecutor(");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf("\n}\n", at));
    // Delegation is argument 3 (`undefined`); argument 4 is the extras object (Phase 10 SA3), whose
    // `beforeState` is the runner (spec § 5.4), built WITHOUT `readsEveryOrigin`, and which carries
    // no standing-rule dependencies.
    expect(body).toMatch(
      /newExecutorOnChannel\(\s*p,\s*consent,\s*undefined,\s*\{\s*beforeState:\s*createBeforeStateRunner\(/,
    );
    expect(body).not.toContain("standingRules");
    expect(body).not.toContain("delegation");
    expect(body).not.toContain("readsEveryOrigin");
    for (const builder of ["buildModelWriteExecutor", "buildAgentWriteExecutor"]) {
      const bAt = src.indexOf(`export function ${builder}(`);
      expect(bAt, builder).toBeGreaterThan(-1);
      const bBody = src.slice(bAt, src.indexOf("\n}\n", bAt));
      expect(bBody, builder).toContain("newDoorExecutor(");
      expect(bBody, builder).not.toContain("standingRules");
      expect(bBody, builder).not.toContain("delegation");
    }
  });

  test("SA2/SA4: the workflow write step's executor is built with NO delegation and the before-state runner", async () => {
    const src = stripComments(await read("packages/gateway/src/engine/run-ask.ts"));
    // SA4: both workflow builders are one-line calls of the private maker, which holds the runner.
    const at = src.indexOf("function newWorkflowWriteExecutor(");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf("\n}\n", at));
    expect(body).toMatch(
      /newExecutorOnChannel\(\s*p,\s*consent,\s*undefined,\s*\{\s*beforeState:\s*createBeforeStateRunner\(/,
    );
    expect(body).not.toContain("delegation");
    expect(body).toMatch(
      /guardContext:\s*\(\)\s*=>\s*\(\{\s*kb:\s*p\.getTribalKbConfig\(\)\s*\}\)/,
    );
    // It offers nothing to the model: the request-context field the door reads is never set here.
    expect(body).not.toContain("connectorWriteExecutor");
  });

  test("SA2: gateway-main builds the workflow executor per run on the run's client and passes the dispatcher's trigger", async () => {
    const src = stripComments(await read("packages/gateway/src/gateway-main.ts"));
    const at = src.indexOf("platform.ipc.setWorkflowRunHandler(");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf("\n  });\n", at));
    expect(body).toContain("buildWorkflowWriteExecutor({");
    expect(body).toMatch(/clientId:\s*ctx\.clientId/);
    expect(body).toMatch(/consentCoordinator:\s*platform\.ipc\.consent/);
    // The trigger is the IPC dispatcher's (ctx.trigger), never read from params here.
    expect(body).toMatch(/trigger:\s*ctx\.trigger/);
    // A demo-rooted gateway builds none (I41).
    expect(body).toMatch(/platform\.paths\.demo === true/);
  });

  test("B3 (R11): the door's runner is built WITH the KB config accessor, which run-ask requires", async () => {
    const src = stripComments(await read("packages/gateway/src/engine/run-ask.ts"));
    // Phase 28 AD1: the runner is built in the door maker, shared by the model door and the act door.
    const at = src.indexOf("function newDoorExecutor(");
    const body = src.slice(at, src.indexOf("\n}\n", at));
    // The CALL's argument text, not the bare name: `guardContext` must be a property of the
    // object passed to `createBeforeStateRunner(`, fed by the run-ask parameter.
    const call = body.slice(body.indexOf("createBeforeStateRunner("));
    const arg = call.slice(0, call.indexOf("\n      }),"));
    expect(arg).toMatch(/guardContext:\s*\(\)\s*=>\s*\(\{\s*kb:\s*p\.getTribalKbConfig\(\)\s*\}\)/);
    // A required parameter: a construction site that forgets it fails typecheck.
    const params = await read("packages/gateway/src/engine/run-ask/param-types.ts");
    expect(stripComments(params)).toMatch(
      /\n {2}getTribalKbConfig: \(\) => TribalKbConfig \| undefined;\n/,
    );
  });

  test("B3 (R11): gateway-main passes the platform KB accessor to BOTH runAsk construction sites", async () => {
    const src = stripComments(await read("packages/gateway/src/gateway-main.ts"));
    const wiring = /getTribalKbConfig:\s*\(\)\s*=>\s*platform\.tribalKbConfig\(\)/;
    const invokeAt = src.search(/platform\.ipc\.setAgentInvokeHandler\((async )?\(ctx\) =>/);
    const chatopsAt = src.indexOf("platform.chatops?.bindAskEngine(");
    expect(invokeAt).toBeGreaterThan(-1);
    expect(chatopsAt).toBeGreaterThan(invokeAt);
    const invoke = src.slice(invokeAt, chatopsAt);
    expect(invoke).toContain("runAsk({");
    expect(invoke).toMatch(wiring);
    const chatopsEnd = src.indexOf("\n  );\n", chatopsAt);
    const chatops = src.slice(chatopsAt, chatopsEnd);
    expect(chatops).toContain("createChatOpsAskEngine((query) => ({");
    expect(chatops).toMatch(wiring);
    // Fail closed on a missing accessor: no optional call anywhere, and the field is required.
    const whole = stripComments(await readSplitModule("packages/gateway/src/gateway-main.ts"));
    expect(whole).not.toMatch(/platform\.tribalKbConfig\?\./);
    const types = stripComments(await read("packages/gateway/src/platform/types.ts"));
    expect(types).toMatch(/\n {2}tribalKbConfig: \(\) => TribalKbConfig \| undefined;/);
  });

  test("the executor is set only on an owner cli/ui, non-demo turn, and cleared otherwise", async () => {
    const src = stripComments(await read("packages/gateway/src/engine/run-ask.ts"));
    const at = src.indexOf("function offerConnectorWriteExecutorIfOwner(");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf("\n}\n", at));
    expect(body).toContain("p.offerConnectorWriteTools === true && !isDemo(p)");
    expect(body).toContain("store.connectorWriteExecutor = buildModelWriteExecutor(p)");
    expect(body).toContain("delete store.connectorWriteExecutor");
  });

  test("the owner-turn map offers the door to cli and ui only; an undeclared client gets none", async () => {
    const { CONNECTOR_WRITE_OFFER_BY_KIND } = await import("../ipc/server/inline-handlers.ts");
    expect({ ...CONNECTOR_WRITE_OFFER_BY_KIND }).toEqual({
      cli: true,
      ui: true,
      editor: false,
      unknown: false,
      mcp: false,
      http: false,
      chatops: false,
      fleet: false,
      push: false,
    });
  });
  // The CALL, not the import: a leftover import must not satisfy the pin.
  const ASK_CALLS_DECLARE = /\bawait\s+declareCliClientKind\s*\(\s*client\s*\)/;
  const REPL_WIRES_DECLARE = /\bdeclareKind\s*:\s*declareCliClientKind\b/;
  const REPL_CORE_CALLS_DECLARE = /\bawait\s+deps\.declareKind\s*\(\s*client\s*\)/;

  test("the CLI's ask calls the declaration, repl wires it into its core, which calls it", async () => {
    const ask = stripComments(await read("packages/cli/src/commands/ask.ts"));
    const repl = stripComments(await read("packages/cli/src/commands/repl.ts"));
    const core = stripComments(await read("packages/cli/src/commands/repl-core.ts"));
    expect(ASK_CALLS_DECLARE.test(ask)).toBe(true);
    expect(REPL_WIRES_DECLARE.test(repl)).toBe(true);
    expect(REPL_CORE_CALLS_DECLARE.test(core)).toBe(true);
    expect(await read("packages/cli/src/lib/declare-client-kind.ts")).toContain('kind: "cli"');
  });

  test("red-proof: an import with the call deleted, or an unwired repl, fails the pins", () => {
    const importOnly = 'import { declareCliClientKind } from "../lib/declare-client-kind.ts";\n';
    expect(ASK_CALLS_DECLARE.test(importOnly)).toBe(false);
    expect(
      ASK_CALLS_DECLARE.test(stripComments(`${importOnly}// await declareCliClientKind(client);`)),
    ).toBe(false);
    expect(REPL_WIRES_DECLARE.test(importOnly)).toBe(false);
    expect(REPL_WIRES_DECLARE.test(`${importOnly}export const d = { declareKind: noop };`)).toBe(
      false,
    );
  });
});
