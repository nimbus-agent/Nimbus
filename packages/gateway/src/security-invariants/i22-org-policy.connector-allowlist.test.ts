import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { asm, fakeVault, read } from "../../test/helpers/security-invariants.ts";
import { CONNECTOR_SERVICE_IDS } from "../connectors/connector-catalog.ts";
import { createConnectorWriteDispatcher } from "../connectors/connector-write-dispatch.ts";
import { CONNECTOR_WRITES } from "../connectors/connector-write-registry.ts";
import {
  type ConnectorWriteContext,
  invokeConnectorWrite,
} from "../connectors/connector-write-transport.ts";
import {
  type LazyMeshToolMap,
  mcpClientToolKey,
  resolveServerTool,
} from "../connectors/lazy-mesh/tool-map.ts";
import { createConnectorDispatcher } from "../connectors/registry.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { connectorAllowPredicate } from "../policy/connector-allowlist.ts";
import { type LocalBaseline, PolicyGate } from "../policy/policy-gate.ts";
import { refreshPolicy } from "../policy/policy-runtime.ts";
import { signPolicy } from "../policy/policy-signing.ts";
import { PolicyStore } from "../policy/policy-store.ts";
import { __setSessionSpawnerForTest } from "../teamvault/connector-session.ts";
import { spawnTeamToolAndCall, spawnTeamWriteAndCall } from "../teamvault/team-tool-spawn.ts";
import { encodeBase64 } from "../util/base64.ts";
import { generateEd25519Keypair } from "../util/ed25519.ts";

describe("I22 — org policy applied only from a signature-verified bundle, monotonic-stricter", () => {
  const baseline: LocalBaseline = {
    retentionDays: 7,
    hitlRequired: new Set(["git.force_push_main"]),
    quorum: new Map(),
    capabilitiesDisabled: new Set(),
  };

  // The connector allowlist (`EnforcedPolicy.connectorAllow`) OFF the mesh. The mesh drops a
  // blocked connector's tools from its own dispatcher map, but the connector-write transport spawns
  // its OWN session, so it checks the allowlist itself: (e) drives the predicate the gateway builds
  // on a real policy gate, (f) pins that the gateway hands the transport exactly that predicate,
  // (g) that the transport consults it before anything else. (h)/(i) pin what lets that
  // per-connector check cover the tool that RUNS: a bare tool id resolves only on the caller's own
  // server, never on a sibling server the same client carries.

  test("(e) the gateway's allowlist predicate decides from the policy gate's CURRENT policy", async () => {
    // `connectorAllowPredicate` is the decision every `connectorAllow` consumer is handed: the
    // mesh's tool filter, sync registration, the admin status report and the write transport.
    // Each consumer's own tests inject a predicate of their own, so without this case a decision
    // that inverted its membership test, ignored the list or captured it once would pass the whole
    // suite. Driven on a REAL gate, through the real apply path (`refreshPolicy`: verify, persist,
    // `applyVerified`); (f) pins that assemble.ts builds its predicate from this helper.
    const kp = generateEd25519Keypair();
    const pubkey = encodeBase64(kp.pubkey);
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const store = new PolicyStore(db);
    store.pinAnchorPubkey(pubkey, "manual", 1);
    const gate = new PolicyGate(store, baseline);
    const ids = [...CONNECTOR_SERVICE_IDS];
    // Premise: the sibling server the bundle below leaves out is a catalogued connector.
    expect(ids).toContain("github_actions");
    const isConnectorAllowed = connectorAllowPredicate(gate);
    const allowedBy = (predicate: (serviceId: string) => boolean) =>
      ids.filter((id) => predicate(id));
    const apply = async (version: number, allow: string) => {
      const toml = `[policy]\nversion=${version}\norg="acme"\n[policy.connectors]\nallow=${allow}\n`;
      const out = await refreshPolicy({
        store,
        gate,
        pinnedPubkey: pubkey,
        nowMs: version,
        fetch: async () => ({ toml, sig: signPolicy(toml, encodeBase64(kp.privkey)) }),
      });
      expect(out.applied).toBe(true);
    };

    // 1. Ungoverned: no allowlist, so every catalogued connector is allowed.
    expect(allowedBy(isConnectorAllowed)).toEqual(ids);

    // 2. A signed allowlist naming only github, applied AFTER the predicate was built: github is
    //    the one connector allowed, its sibling server github_actions refused with the rest.
    await apply(1, `["github"]`);
    expect(allowedBy(isConnectorAllowed)).toEqual(["github"]);

    // 3. A later bundle without github: the SAME predicate refuses it on its next call.
    await apply(2, `["slack"]`);
    expect(allowedBy(isConnectorAllowed)).toEqual(["slack"]);

    // 4. A restart rehydrates the last-valid bundle, and a predicate built at boot agrees.
    expect(allowedBy(connectorAllowPredicate(new PolicyGate(store, baseline)))).toEqual(["slack"]);
  });

  test("(f) assemble.ts hands the write transport the policy gate's own allowlist, read per call", async () => {
    // The transport's own tests drive an INJECTED predicate, so they would pass just as well if
    // the gateway injected `() => true`. This pins the link they cannot see, from the policy gate
    // through the team-credential contexts and `PlatformServices` to the dispatcher the gateway
    // installs. Comments stripped: every pattern below is about code, never prose.
    const src = stripComments(await read("packages/gateway/src/platform/assemble.ts"));
    const policyBootSrc = await asm.code("assemble/policy-identity-boot.ts");

    // 1. The predicate is `connectorAllowPredicate` over the gate this function built: the
    //    decision (e) drives, which reads `policyGate.enforced()` on every call. The value this
    //    function captures at boot for its audit rows (`enforcedConnectorAllow`) never changes.
    //    The helper is imported and named nowhere else, so no local copy can stand in for it.
    const boot = asm.body(policyBootSrc, "function bootPolicyGateWithConnectorAllowlist(");
    expect(boot).toContain(
      "return { policyStore, policyGate, isConnectorAllowed: connectorAllowPredicate(policyGate) };",
    );
    const imported = policyBootSrc.match(
      /import \{([^}]*)\} from "\.\.\/\.\.\/policy\/connector-allowlist\.ts";/,
    );
    expect(imported?.[1]?.split(",").map((name) => name.trim())).toContain(
      "connectorAllowPredicate",
    );

    // 2. Booted ONCE, before the one construction of the team-credential contexts, which is handed
    //    that predicate.
    const booted =
      "const { policyStore, policyGate, isConnectorAllowed } = bootPolicyGateWithConnectorAllowlist(";
    expect(src.split(booted)).toHaveLength(2);
    const calls = [...src.matchAll(/(?<!function )buildTeamCredentialContexts\(/g)];
    expect(calls).toHaveLength(1);
    const callAt = calls[0]?.index ?? -1;
    expect(src.indexOf(booted)).toBeLessThan(callAt);
    expect(src.slice(callAt, src.indexOf("});", callAt))).toMatch(/\n\s*isConnectorAllowed,\n/);

    // 3. Inside, the transport's context carries the predicate it was handed, not a stand-in.
    const credentials = await asm.code("assemble/team-credentials.ts");
    const contexts = asm.body(credentials, "function buildTeamCredentialContexts(");
    expect(contexts).toMatch(/const \{[^}]*\bisConnectorAllowed\b[^}]*\} = deps;/);
    const literalAt = contexts.indexOf("const connectorWriteDeps: ConnectorWriteContext = {");
    expect(literalAt).toBeGreaterThan(-1);
    expect(contexts.slice(literalAt, contexts.indexOf("\n  };", literalAt))).toMatch(
      /\n\s*isConnectorAllowed,\n/,
    );

    // 4. That context leaves assembly as `PlatformServices.connectorWriteDeps`, unchanged: the
    //    services literal carries the binding itself, and `assemblePlatformServices` names it only
    //    at its destructuring, the capture door, the ChatOps boot (pinned by (j)) and that literal,
    //    with no widened copy and no later reassignment. The gateway then wraps its executor's dispatcher in the
    //    write transport with exactly it.
    const assembly = asm.body(src, "export async function assemblePlatformServices(");
    expect(assembly).toContain("return services;");
    const servicesAt = assembly.indexOf("const services: PlatformServices = {");
    expect(servicesAt).toBeGreaterThan(-1);
    expect(assembly.slice(servicesAt, assembly.indexOf("\n  };", servicesAt))).toMatch(
      /\n\s*connectorWriteDeps,\n/,
    );
    // The destructuring from `buildTeamCredentialContexts`, the capture door's boot, the ChatOps boot
    // (see (j)) and the services literal: four.
    expect(assembly.match(/\bconnectorWriteDeps\b/g)).toHaveLength(4);
    const handedAt = assembly.indexOf("const captureDoor = createCaptureDoor({");
    expect(handedAt).toBeGreaterThan(-1);
    expect(assembly.slice(handedAt, assembly.indexOf("\n  });", handedAt))).toMatch(
      /\n\s*connectorWriteDeps,/,
    );
    // In that module: the parameter, its destructuring, the I28 act door's dispatcher inside the
    // `captureRpcCtx.act` wiring, and that wiring's typed-preview credential READ
    // (`previewCredentialResolver`, which reads `.credentialFor(s).credential` and adds the GitHub
    // Enterprise Server instance, no copy of the context), both pinned exactly just below: four.
    const doorSrc = await asm.code("assemble/capture-door-boot.ts");
    expect(doorSrc.match(/\bconnectorWriteDeps\b/g)).toHaveLength(4);
    expect(doorSrc).toContain("readonly connectorWriteDeps: ConnectorWriteContext;");
    const captureAt = doorSrc.indexOf("ipcOpts.captureRpcCtx = {");
    expect(captureAt).toBeGreaterThan(-1);
    const captureCtx = doorSrc.slice(captureAt, doorSrc.indexOf("\n      };", captureAt));
    const actAt = captureCtx.indexOf("act: {");
    expect(actAt).toBeGreaterThan(-1);
    expect(captureCtx.slice(actAt)).toMatch(
      /^act: \{\s*dispatcher: createConnectorWriteDispatcher\(\s*createConnectorDispatcher\(meshDispatcherClient\(connectorMesh\)\),\s*connectorWriteDeps,?\s*\),/,
    );
    expect(captureCtx.match(/\bconnectorWriteDeps\b/g)).toHaveLength(2);
    expect(captureCtx).toContain(
      "previewCredentialFor: previewCredentialResolver(connectorWriteDeps, connectorMesh),",
    );
    const main = stripComments(await read("packages/gateway/src/gateway-main.ts"));
    expect(main).toMatch(
      /createConnectorWriteDispatcher\(\s*createConnectorDispatcher\(dispatcherClient, accessReadOptions\(platform\.paths\.configDir\)\),\s*platform\.connectorWriteDeps,?\s*\)/,
    );
  });

  test("(j) the federated invoke gate and the ChatOps executor get that same allowlist and transport", async () => {
    // Two more off-mesh doors, each pinned from the boot predicate to its consumer. The invoke gate's
    // own tests drive an injected predicate, and the ChatOps boot takes its dispatcher as a dep, so
    // neither would notice a stand-in here. Comments stripped: every pattern below is about code.
    const src = stripComments(await read("packages/gateway/src/platform/assemble.ts"));
    const federationSrc = await asm.code("assemble/federation-boot.ts");
    const chatopsSrc = await asm.code("assemble/chatops-boot.ts");
    const onlyCall = (name: string): string => {
      const calls = [...src.matchAll(new RegExp(`(?<!function )${name}\\(`, "g"))];
      expect(calls, name).toHaveLength(1);
      const at = calls[0]?.index ?? -1;
      return src.slice(at, src.indexOf("});", at));
    };

    // 1. Federation: the boot predicate itself reaches the anchor's team-vault backing, which
    //    `federation.invoke` hands to `answerFederatedInvoke`.
    expect(onlyCall("bootFederationIntoIpcOpts")).toMatch(/\n\s*isConnectorAllowed,\n/);
    const federation = asm.body(federationSrc, "async function bootFederationIntoIpcOpts(");
    expect(federation).toMatch(/const \{[^}]*\bisConnectorAllowed\b[^}]*\} = opts;/);
    const teamVaultAt = federation.indexOf("const teamVault = {");
    expect(teamVaultAt).toBeGreaterThan(-1);
    // The literal's last field ends the slice, so the shorthand need not be followed by a newline.
    expect(federation.slice(teamVaultAt, federation.indexOf("\n  };", teamVaultAt))).toMatch(
      /\n\s*isConnectorAllowed,(?:\n|$)/,
    );
    const rpc = stripComments(await read("packages/gateway/src/ipc/federation-rpc.ts"));
    expect(rpc).toMatch(
      /answerFederatedInvoke\([\s\S]*?isConnectorAllowed: tv\.isConnectorAllowed,/,
    );

    // 2. ChatOps: the executor's real dispatcher is wrapped in the write transport with the one
    //    `connectorWriteDeps`, exactly as `runAsk`'s is in gateway-main.ts, so an owner-approved write
    //    from chat selects its configured credential and asks the allowlist first.
    expect(onlyCall("bootChatopsIntoAssembly")).toMatch(/\n\s*connectorWriteDeps,\n/);
    const chatops = asm.body(chatopsSrc, "async function bootChatopsIntoAssembly(");
    expect(chatops).toMatch(/const \{[^}]*\bconnectorWriteDeps\b[^}]*\} = deps;/);
    expect(chatops).toMatch(
      /dispatcher:\s*chatopsE2eSinkDir === undefined \|\| chatopsE2eSinkDir === ""\s*\?\s*createConnectorWriteDispatcher\(\s*createConnectorDispatcher\(meshDispatcherClient\(connectorMesh\)\),\s*connectorWriteDeps,?\s*\)/,
    );
  });

  test("(g) the write transport refuses a blocked connector BEFORE it selects a credential", async () => {
    // Every dispatchable connector write, through the wrapper the gateway installs around the
    // executor's dispatcher. A blocked connector must reach neither credential selection
    // (`credentialFor`), nor the team hand-off, nor a spawn, whichever credential it is pinned to.
    const services = CONNECTOR_WRITES.map((w) => w.service);
    const listedKeys = CONNECTOR_WRITES.map((w) => mcpClientToolKey(w.service, w.toolId));
    const spawned: string[] = [];
    const ran: string[] = [];

    const runEveryWrite = async (allowed: boolean, credential: "personal" | "team") => {
      const seen = {
        asked: [] as string[],
        selected: [] as string[],
        handedOff: [] as string[],
        refused: 0,
        fellThrough: 0,
      };
      spawned.length = 0;
      ran.length = 0;
      const dispatcher = createConnectorWriteDispatcher(
        {
          dispatch: async () => {
            seen.fellThrough++;
            return {};
          },
        },
        {
          vault: fakeVault(),
          sandboxCwd: "/tmp",
          isConnectorAllowed: (service) => {
            seen.asked.push(service);
            return allowed;
          },
          credentialFor: (service) => {
            seen.selected.push(service);
            return credential === "team" ? { credential, teamEntry: "e" } : { credential };
          },
          runTeamInvoke: async (req) => {
            seen.handedOff.push(req.toolId);
            return {};
          },
        },
      );
      for (const w of CONNECTOR_WRITES) {
        try {
          await dispatcher.dispatch({ type: w.actionType, payload: {} });
        } catch (err) {
          expect(String(err)).toContain(
            `connectors.${w.service}: blocked by the org policy's connector allowlist (I22)`,
          );
          seen.refused++;
        }
      }
      return seen;
    };

    try {
      // Each session is served what a real one lists: every write, keyed `<server>_<tool>`.
      __setSessionSpawnerForTest((req) => {
        spawned.push(req.service);
        const listing: LazyMeshToolMap = {};
        for (const key of listedKeys) listing[key] = { execute: async () => void ran.push(key) };
        return { listTools: async () => listing, disconnect: async () => {} };
      });
      for (const credential of ["personal", "team"] as const) {
        const blocked = await runEveryWrite(false, credential);
        expect(blocked.asked).toEqual(services);
        expect(blocked.refused).toBe(CONNECTOR_WRITES.length);
        // Nothing past the check: no credential selected, no team hand-off, no process, no tool.
        expect(blocked.selected).toEqual([]);
        expect(blocked.handedOff).toEqual([]);
        expect(spawned).toEqual([]);
        expect(ran).toEqual([]);
        expect(blocked.fellThrough).toBe(0);

        // Control: allowed, the same writes DO select a credential and run, so the empty lists
        // above are the check's doing rather than a dispatcher that never got that far.
        const allowed = await runEveryWrite(true, credential);
        expect(allowed.refused).toBe(0);
        expect(allowed.selected).toEqual(services);
        expect(allowed.handedOff).toEqual(
          credential === "team" ? CONNECTOR_WRITES.map((w) => w.toolId) : [],
        );
        expect(spawned).toEqual(credential === "team" ? [] : services);
        expect(ran).toEqual(credential === "team" ? [] : listedKeys);
      }
    } finally {
      __setSessionSpawnerForTest(undefined);
    }
  });

  test("(h) a bare tool id never resolves onto a sibling server the same client carries", () => {
    // `MCPClient.listTools()` keys a tool `<server>_<tool>`, and one first-party server name can
    // extend another: the github spawner registers `github` AND `github_actions` in ONE client, so
    // `github_` + `actions_<tool>` spells github_actions' key exactly. The pairs are derived from
    // the catalogue, not listed, so a nested pair added later is covered the day it lands.
    const ids = [...CONNECTOR_SERVICE_IDS];
    const nested = ids.flatMap((outer) =>
      ids.filter((inner) => inner.startsWith(`${outer}_`)).map((inner) => [outer, inner] as const),
    );
    expect(nested).toContainEqual(["github", "github_actions"]);
    for (const [outer, inner] of nested) {
      const own = mcpClientToolKey(outer, "own_tool");
      const sibling = mcpClientToolKey(inner, "sibling_tool");
      const tools: LazyMeshToolMap = { [own]: {}, [sibling]: {} };
      // Premise: prefixed with the caller's server name, this bare id IS the sibling's listed key.
      const spelling = `${inner.slice(outer.length + 1)}_sibling_tool`;
      expect(mcpClientToolKey(outer, spelling)).toBe(sibling);
      expect(resolveServerTool(tools, outer, spelling), `${outer} <- ${spelling}`).toBeUndefined();
      // Controls: each server's own tool resolves by its bare id, the sibling's on ITS server.
      expect(resolveServerTool(tools, outer, "own_tool")).toBe(tools[own]);
      expect(resolveServerTool(tools, inner, "sibling_tool")).toBe(tools[sibling]);
    }
  });

  test("(i) every seam that resolves a bare id runs the NAMED connector's tool, so a blocked sibling stays blocked", async () => {
    // The github spawner's client as a real session lists it, and an org policy that allows
    // `github` but blocks `github_actions`. The write transport checks the connector it is ASKED
    // for, so the blocked tool, named as a bare id on the allowed server, must find nothing.
    const ran: string[] = [];
    const listing: LazyMeshToolMap = {};
    for (const [server, name] of [
      ["github", "github_pr_list"],
      ["github_actions", "gha_run_trigger"],
    ] as const) {
      const key = mcpClientToolKey(server, name);
      listing[key] = { execute: async () => void ran.push(key) };
    }
    const ctx: ConnectorWriteContext = {
      vault: fakeVault(),
      sandboxCwd: "/tmp",
      isConnectorAllowed: (service) => service !== "github_actions",
      credentialFor: () => ({ credential: "personal" }),
      runTeamInvoke: () => Promise.reject(new Error("not the team path")),
    };
    const personalWrite = (writeToolId: string) =>
      invokeConnectorWrite(ctx, { service: "github", writeToolId, args: {} });
    // The team-credentialed local write's seam (`localOpInvokeCtx` in assemble.ts).
    const teamWrite = (toolId: string) =>
      spawnTeamWriteAndCall({
        service: "github",
        toolId,
        args: {},
        vaultView: fakeVault(),
        sandboxCwd: "/tmp",
      });
    // The mesh dispatcher resolves a bare `mcpToolId` on the service of the action's type. The
    // mesh's own map is policy-filtered before it gets there, so for it the rule is what keeps a
    // bare id on the connector of the action even when both are allowed; same listing here.
    const mesh = createConnectorDispatcher({ listTools: async () => listing });
    const meshRun = (type: string, mcpToolId: string) =>
      mesh.dispatch({ type, payload: { mcpToolId } });

    try {
      __setSessionSpawnerForTest(() => ({
        listTools: async () => listing,
        disconnect: async () => {},
      }));
      // Premise: asked for by its own connector, the blocked tool never gets past the policy.
      await expect(
        invokeConnectorWrite(ctx, {
          service: "github_actions",
          writeToolId: "gha_run_trigger",
          args: {},
        }),
      ).rejects.toThrow("blocked by the org policy's connector allowlist (I22)");

      // The same tool spelled as a bare id on the ALLOWED server: the policy check passes, and
      // the lookup refuses the key, because a longer sibling server owns it.
      const spelling = "actions_gha_run_trigger";
      const miss = `connector-session: tool "${spelling}" not found for service "github"`;
      await expect(personalWrite(spelling)).rejects.toThrow(miss);
      await expect(teamWrite(spelling)).rejects.toThrow(miss);
      await expect(meshRun("github.workflow.run", spelling)).rejects.toThrow("Tool not found");
      expect(ran).toEqual([]);

      // Controls: each seam runs the named connector's own tool by its bare id.
      await personalWrite("github_pr_list");
      await teamWrite("github_pr_list");
      await meshRun("github.pr.list", "github_pr_list");
      expect(ran).toEqual([
        "github_github_pr_list",
        "github_github_pr_list",
        "github_github_pr_list",
      ]);

      // The one seam that must NOT resolve: the federated anchor's, whose id a grant was made on.
      // A bare id names nothing there; only the exact listed key runs.
      ran.length = 0;
      const federated = (toolId: string) =>
        spawnTeamToolAndCall({
          service: "github",
          toolId,
          args: {},
          vaultView: fakeVault(),
          sandboxCwd: "/tmp",
        });
      await expect(federated("github_pr_list")).rejects.toThrow(
        'connector-session: tool "github_pr_list" not found for service "github"',
      );
      await federated("github_github_pr_list");
      expect(ran).toEqual(["github_github_pr_list"]);
    } finally {
      __setSessionSpawnerForTest(undefined);
    }
  });
});
