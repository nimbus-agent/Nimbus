import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read, readDirConcat, readDirFiles } from "../../test/helpers/security-invariants.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { COMPUTER_RPC_BY_KIND } from "../ipc/_lib/owner-kinds.ts";
import { type ComputerRpcCtx, dispatchComputerRpc } from "../ipc/computer-rpc.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";

const COMPUTE_DISPATCHERS = "packages/gateway/src/ipc/server/dispatchers/tribal-compute-rpcs.ts";
const COMPUTER_USE_BOOT = "packages/gateway/src/platform/assemble/computer-use-boot.ts";

describe("I35 — computer-use actuation only inside an approved envelope", () => {
  test("performActuation is called only from cu-gate.ts (and defined ONCE in cu-actuate.ts)", async () => {
    // Review finding: an earlier version collected the FILE PATHS with a match, not OCCURRENCE
    // COUNTS, so a second, illegitimate direct call inside `cu-actuate.ts` (expected once, for its
    // own declaration) left the set unchanged and this test green. Counting matches per file closes
    // that, as the static audit's `checkActuationConfinement` does.
    const files = await readDirFiles("packages/gateway/src");
    const matchesByFile = new Map<string, number>();
    for (const f of files) {
      const n = (stripComments(f.contents).match(/\bperformActuation\s*\(/g) ?? []).length;
      if (n > 0) matchesByFile.set(`packages/gateway/src/${f.rel}`, n);
    }
    expect(Object.fromEntries(matchesByFile)).toEqual({
      "packages/gateway/src/computer-use/cu-actuate.ts": 1, // the declaration, exactly once
      // TWO legitimate calls, one per lane arm of `runActionExclusive` — pinned as a COUNT rather
      // than as "the gate contains at least one", because that is what makes a THIRD call, added
      // anywhere in this file, a failure a reader has to justify rather than a silent widening of
      // the one function that turns a model proposal into a real interaction with the host.
      "packages/gateway/src/computer-use/cu-gate.ts": 2,
    });
  });

  test("performActuation is never IMPORTED outside cu-gate.ts, under any alias", async () => {
    // Second review finding on the same test: a call-text scan (however precisely counted) is
    // defeated by an ALIASED import — `import { performActuation as invoke }` followed by
    // `invoke(lane, req)` contains no `performActuation(` call-shaped text anywhere, so the test
    // above would stay green while a second, unauthorized path to the host exists. Closed at the
    // IMPORT, not the call: no file other than the gate may import the symbol under any local
    // name — if it can never enter scope elsewhere, there is no alias left to call it through.
    // Same fix mirrored onto the static audit's `checkActuationConfinement`.
    const files = await readDirFiles("packages/gateway/src");
    const importers = files
      .filter((f) => f.rel !== "computer-use/cu-gate.ts")
      .filter((f) =>
        /\bimport\s*\{[^}]*\bperformActuation\b[^}]*\}\s*from/.test(stripComments(f.contents)),
      )
      .map((f) => `packages/gateway/src/${f.rel}`)
      .sort();
    expect(importers).toEqual([]);
  });

  test("no browser-DRIVING CAPABILITY exists outside cu-lanes/", async () => {
    // D26(b), WIDENED when the real driver landed. The old assertion scanned for a `playwright`
    // import only -- and the shipped driver is raw CDP over a WebSocket with no dependency at all,
    // so a file opening its own socket and clicking would have passed it silently. A CDP client
    // cannot do anything without NAMING a protocol method, whatever transport it uses, so the
    // method literal is what actually carries the confinement.
    const files = await readDirFiles("packages/gateway/src");
    const libRe =
      /(?:from\s*|import\s*\(\s*|require\s*\(\s*)["'](?:playwright(?:-core)?|puppeteer(?:-core)?|chrome-remote-interface|selenium-webdriver|chrome-launcher)["']/;
    const cdpRe =
      /["'`](?:Page|DOM|DOMDebugger|Runtime|Input|Target|Fetch|Network|Browser|Emulation|Security|Storage|Overlay|Accessibility)\.[A-Za-z][A-Za-z0-9]*["'`]/;
    const offenders = files
      .filter((f) => !f.rel.startsWith("computer-use/cu-lanes/"))
      .filter((f) => !f.rel.endsWith(".test.ts"))
      .filter((f) => {
        const src = stripComments(f.contents);
        return libRe.test(src) || cdpRe.test(src);
      })
      .map((f) => `packages/gateway/src/${f.rel}`)
      .sort();
    expect(offenders).toEqual([]);
  });

  test.each([
    ["openBrowserLane", "packages/gateway/src/computer-use/cu-lanes/browser.ts"],
    ["openTerminalLane", "packages/gateway/src/computer-use/cu-lanes/terminal.ts"],
  ])(
    "D26(c): %s is named ONLY by its definition and the one wiring site",
    async (symbol, definition) => {
      // Confining the driver capability to `cu-lanes/` is not enough on its own: a wiring layer has
      // to reach into that directory once per lane to hand the constructor to the gate, and that one
      // legitimate import is enough for a second, illegitimate one to hide beside it. Any file that
      // can import a lane constructor gets a live lane and can drive it — `lane.click()`, or
      // `lane.write()` on the terminal — with no envelope, no classification, no consent, no audit
      // row, while D26(a) sees no `performActuation(` and D26(b) sees no protocol text, because the
      // capability arrived as a function VALUE. Same shape as D22(f) for `wrapLedgeredEmbedder`.
      //
      // GENERALISED over both constructors rather than left browser-only: the static rule covers
      // both, and a runtime test that knew about only one would leave the newer constructor
      // asserted by the backstop alone — with the authoritative half silent about it.
      const files = await readDirFiles("packages/gateway/src");
      const namers = files
        .filter((f) => !f.rel.endsWith(".test.ts"))
        .filter((f) => new RegExp(String.raw`\b${symbol}\b`).test(stripComments(f.contents)))
        .map((f) => `packages/gateway/src/${f.rel}`)
        .sort();
      expect(namers).toEqual([definition, COMPUTER_USE_BOOT].sort());
    },
  );

  test("the MODEL-FACING tool layer cannot construct a lane (CuRunDeps has no openLane)", async () => {
    // The whole `CuGateDeps` used to be handed to `cu-tools.ts` and, through it, to
    // `engine/agent.ts`. Removing the capability is the fix rather than a third static rule over
    // it: a layer that cannot NAME a lane constructor cannot construct one, and that holds for code
    // nobody has written yet.
    const gate = await read("packages/gateway/src/computer-use/cu-gate/types.ts");
    // Sliced to the END OF THE DECLARATION, not to the next named interface. It used to run to
    // `export interface CuGateDeps`, which silently widened to cover everything declared in
    // between — and the moment the per-lane seam groups landed there, the slice contained the very
    // capability names it exists to assert are absent. A slice bounded by an unrelated landmark is
    // a test that changes meaning when a neighbour moves.
    const runDepsStart = gate.indexOf("export interface CuRunDeps");
    expect(runDepsStart).toBeGreaterThanOrEqual(0);
    const runDeps = gate.slice(runDepsStart, gate.indexOf("\n}", runDepsStart) + 2);
    expect(runDeps.length).toBeGreaterThan(0);
    expect(runDeps).toContain("requestApproval"); // proves the slice really covers the interface
    for (const capability of [
      "openLane",
      "buildLaunchPolicy",
      "assertLaunchable",
      "resolveBrowserPath",
      "lanes",
    ]) {
      expect(runDeps).not.toContain(capability);
    }
    // And the tool layer takes the narrowed shape, not the full one.
    const tools = await read("packages/gateway/src/computer-use/cu-tools.ts");
    expect(tools).toContain("CuRunDeps");
    expect(stripComments(tools)).not.toContain("CuGateDeps");
    // The agent is `engine/agent.ts` and the modules under `engine/agent/`.
    const agentModules = await readDirConcat("packages/gateway/src/engine/agent");
    expect(agentModules).not.toBe("");
    const agent = `${await read("packages/gateway/src/engine/agent.ts")}\n${agentModules}`;
    expect(stripComments(agent)).not.toContain("CuGateDeps");
  });

  test("the pre-consent launch assertion is over the policy that ACTUALLY launches", async () => {
    // I35 re-verify item 2. `browserLanePolicy` was a `SandboxPolicy` asserted against
    // `canConfine` and then never used to launch anything -- a statement about the wrong object.
    // The gate now builds ONE launch policy, asserts it, and passes the SAME binding to
    // `openLane`; the driver spawns its `argv` verbatim.
    const gate = stripComments(await read("packages/gateway/src/computer-use/cu-gate.ts"));
    // Lane preparation moved to `cu-gate/prepare-lane.ts`; the negatives cover every gate module.
    const sib = (n: string) => read(`packages/gateway/src/computer-use/cu-gate/${n}.ts`);
    const prepare = stripComments(await sib("prepare-lane"));
    const others = ["action-audit", "browser-input", "kinds", "live-sessions", "types"].map(sib);
    for (const src of [gate, prepare, ...(await Promise.all(others)).map(stripComments)]) {
      expect(src).not.toContain("browserLanePolicy");
      // The terminal lane's `canConfine` is reached only through the injected `assertLaunchable`.
      expect(src).not.toContain("canConfine");
    }
    // PER LANE, as the PROPERTY (each lane builds ONE policy, asserts it, and carries it to `openLane`).
    for (const lane of ["browser", "terminal"]) {
      expect(prepare).toContain(`deps.lanes.${lane}.buildLaunchPolicy(`);
      expect(prepare).toContain(`deps.lanes.${lane}.assertLaunchable(launch)`);
    }
    // The SAME binding, not a rebuild: both `openLane` calls take the prepared object. A
    // `buildLaunchPolicy` call inside an `openLane` argument would typecheck and silently
    // reintroduce the drift this replaced, so it must appear nowhere in that position.
    expect(gate.match(/launch: prepared\.launch,/g) ?? []).toHaveLength(2);
    expect(gate).not.toMatch(/openLane\([^)]*buildLaunchPolicy/);

    // And each driver spawns what it was handed, verbatim.
    const browserDriver = stripComments(
      await read("packages/gateway/src/computer-use/cu-lanes/browser.ts"),
    );
    expect(browserDriver).toContain("opts.launch.argv");
    const terminalDriver = stripComments(
      await read("packages/gateway/src/computer-use/cu-lanes/terminal.ts"),
    );
    expect(terminalDriver).toContain("launch.shellPath");
    expect(terminalDriver).toContain("launch.argv");
    expect(terminalDriver).toContain("launch.policy");
  });

  test("I35 (OR-MCU-2): the computer-use brokers are unicast and human-only, and have no broadcast arm", async () => {
    const { cuEnvelopeConsent, cuActionConsent } = await import(
      "../computer-use/cu-consent-broker.ts"
    );
    const { ConsentBroker } = await import("../util/consent-broker.ts");
    for (const b of [cuEnvelopeConsent, cuActionConsent]) {
      expect(b).not.toBeInstanceOf(ConsentBroker);
      expect("setBroadcast" in b).toBe(false);
      expect("request" in b).toBe(false);
    }
    const { CuUnicastConsentBroker } = await import("../computer-use/cu-unicast-broker.ts");
    const b = new CuUnicastConsentBroker<object>("computer.actionRequest");
    const sentTo: string[] = [];
    b.setUnicast((clientId) => {
      sentTo.push(clientId);
      return true;
    });
    const p = b.requestFor("opener", {}, 60_000);
    const id = b.pendingIds()[0] ?? "";
    expect(sentTo).toEqual(["opener"]);
    // Another connection cannot answer; the opener's scripted answer is a denial.
    expect(b.respondFrom(id, true, { clientId: "other", answerSource: "human" })).toBe(false);
    expect(b.respondFrom(id, true, { clientId: "opener", answerSource: "script" })).toBe(true);
    expect(await p).toBe(false);
    b.clear();
  });

  test("I35 (OR-MCU-2) wiring: action prompts use the opener's channel; the transport passes the server's connection id; assemble unicasts and settles on disconnect", async () => {
    const gate = stripComments(await read("packages/gateway/src/computer-use/cu-gate.ts"));
    const approve = gate.slice(gate.indexOf("async function approveThisAction("));
    const body = approve.slice(0, approve.indexOf("\n}\n"));
    expect(body).toContain("await ctx.openDeps.requestApproval(");
    expect(body).not.toContain("ctx.deps.requestApproval");

    const rpc = stripComments(await read("packages/gateway/src/ipc/computer-rpc.ts"));
    expect(rpc).toContain("respondFrom(requestId, approved, from)");
    expect(rpc).toContain(
      "const from = { clientId: ctx.clientId, answerSource: answerSourceOf(params) }",
    );
    expect(rpc).not.toMatch(/\.respond\(/);
    const dispatchers = stripComments(await read(COMPUTE_DISPATCHERS));
    expect(dispatchers).toContain(
      "const caller = { clientId, kind: ctx.getClientKind(clientId) };",
    );
    expect(dispatchers).toContain("dispatchComputerRpc(method, params, rpc, caller)");

    const boot = stripComments(await read(COMPUTER_USE_BOOT));
    expect(boot).toContain("cuEnvelopeConsent.requestVerdictFor(clientId, input, ttlMs)");
    expect(boot).toContain("cuActionConsent.requestVerdictFor(clientId, input, ttlMs)");
    expect(boot).toContain("cuEnvelopeConsent.setUnicast(");
    expect(boot).toContain("cuActionConsent.setUnicast(");
    expect(boot).not.toMatch(/cu(?:Envelope|Action)Consent\.setBroadcast\(/);
    expect(boot).toContain("cuEnvelopeConsent.onClientDisconnect(clientId)");
    expect(boot).toContain("cuActionConsent.onClientDisconnect(clientId)");
    // The gateway's start hands on both events: a connection that went away, and the server that exists.
    const assemble = stripComments(await read("packages/gateway/src/platform/assemble.ts"));
    expect(assemble).toMatch(
      /ipcOpts\.onClientDisconnected = \(clientId\) => \{[^}]*computerUseBoot\.onClientDisconnected\(clientId\);\s*\};/,
    );
    const server = assemble.indexOf("const ipc = createIpcServer(ipcOpts);");
    expect(server).toBeGreaterThan(0);
    expect(assemble.indexOf("computerUseBoot.bindIpc(ipc);")).toBeGreaterThan(server);
  });

  test("I35: every computer.* method answers only a connection that declared cli", async () => {
    const kinds = Object.keys(COMPUTER_RPC_BY_KIND) as ClientKind[];
    expect(kinds.filter((kind) => COMPUTER_RPC_BY_KIND[kind])).toEqual(["cli"]);
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 57);
    let built = 0;
    const { ctx } = { ctx: { gateDepsFor: () => ({ db, built: ++built }) } };
    const methods = ["sessionOpen", "act", "sessionStatus", "sessionClose", "approvalRespond"];
    for (const method of methods.map((m) => `computer.${m}`)) {
      for (const kind of kinds) {
        const caller = { clientId: "c1", kind };
        const call = async () =>
          dispatchComputerRpc(method, {}, ctx as unknown as ComputerRpcCtx, caller);
        const refusal = await call().then(
          () => "",
          (e: Error & { rpcCode?: number }) => `${String(e.rpcCode)} ${e.message}`,
        );
        const cliOnly = `-32000 ERR_COMPUTER_CLI_ONLY: ${method} `;
        if (kind === "cli") expect(refusal, method).not.toContain("ERR_COMPUTER_CLI_ONLY");
        else expect(refusal, `${method} ${kind}`).toStartWith(cliOnly);
      }
    }
    expect(built).toBe(1); // only the CLI's own status question reached the session table
    db.close();
  });

  test("I35 (OR-MCU-1): only a cli caller may bind a session; runAsk binds only on a non-demo turn the platform resolves; the agent offers it per request", async () => {
    const { COMPUTER_USE_OFFER_BY_KIND } = await import("../ipc/server/inline-handlers.ts");
    expect({ ...COMPUTER_USE_OFFER_BY_KIND }).toEqual({
      cli: true,
      ui: false,
      editor: false,
      unknown: false,
      mcp: false,
      http: false,
      chatops: false,
      fleet: false,
      push: false,
    });
    const runAsk = stripComments(await read("packages/gateway/src/engine/run-ask.ts"));
    const at = runAsk.indexOf("function bindComputerUseIfOwner(");
    const bind = runAsk.slice(at, runAsk.indexOf("\n}\n", at));
    expect(bind).toContain("delete store.computerUse"); // a NAMED session is driven or fails loudly
    expect(bind).toContain("if (p.offerComputerUse !== true) {");
    expect(bind).toContain("if (isDemo(p)) throw new ComputerUseTurnError(");
    expect(bind).toContain("COMPUTER_USE_TURN_REFUSALS.notOpen");
    expect(bind).toContain("COMPUTER_USE_TURN_REFUSALS.noAgent");
    const guards = stripComments(await read("packages/gateway/src/engine/run-ask/turn-guards.ts"));
    expect(runAsk).toContain("const forcedReason = forcedConversationalReason(p);");
    expect(guards).toContain(
      'if (p.computerSessionId !== undefined) return "a computer-use turn bypasses the classifier";',
    );
    const withdraw = runAsk.slice(runAsk.indexOf("function withdrawOfferedExecutors("));
    expect(withdraw.slice(0, withdraw.indexOf("\n}\n"))).toContain("delete store.computerUse");
    const agent = stripComments(await read("packages/gateway/src/engine/agent.ts"));
    expect(agent).toContain("const cu = getAgentRequestComputerUse();");
    const agentModules = stripComments(await readDirConcat("packages/gateway/src/engine/agent"));
    expect(agentModules).not.toBe("");
    expect(`${agent}\n${agentModules}`).not.toMatch(/deps\.computerUse/);
    const boot = stripComments(await read(COMPUTER_USE_BOOT));
    const resolver = boot.slice(boot.indexOf("const computerUseFor = ("));
    const r = resolver.slice(0, resolver.indexOf("\n  };\n"));
    expect(r).toContain("if (!cuConfig.enabled) return undefined;");
    expect(r).toContain("liveSessionLane(sessionId)");
    expect(r).toContain("const runDeps: CuRunDeps");
    expect(r).not.toContain("lanes");
  });
});
