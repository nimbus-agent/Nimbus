// What the gateway's start does for generated tools (I39, I40, I60): what an earlier process left behind goes first,
// saved tools load only while the owner and the policy allow it, a saved tool starts only from verified bytes, and
// creating and saving ask through prompts of their own.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  artifact,
  createSavedTool,
} from "../../toolgen/testing/toolgen-boot-reconcile.test-helpers.ts";
import { fakeSubprocess } from "../../toolgen/testing/toolgen-client.test-helpers.ts";
import { artifactDigest } from "../../toolgen/toolgen-artifact.ts";
import {
  type ToolgenApprovalInput,
  toolgenConsent,
  toolgenSaveConsent,
} from "../../toolgen/toolgen-consent-broker.ts";
import { toolCredentialKey, writeToolCredential } from "../../toolgen/toolgen-credentials.ts";
import { TOOLGEN_SIGNING_PUBKEY } from "../../toolgen/toolgen-keypair.ts";
import { setSavedToolDisabled } from "../../toolgen/toolgen-saved-repo.ts";
import { savedToolDir } from "../../toolgen/toolgen-saved-store.ts";
import { toolScriptDir } from "../../toolgen/toolgen-script-store.ts";
import {
  BROKERED_FETCH_METHOD,
  ERR_TOOLGEN_ARTIFACT_CHANGED,
  ERR_TOOLGEN_MODEL_ACCESS_WITHDRAWN,
  ERR_TOOLGEN_NOT_SAVED,
  ERR_TOOLGEN_PUBKEY_UNAVAILABLE,
} from "../../toolgen/toolgen-types.ts";
import { setupBootModuleTests, until } from "./testing/boot-modules.test-helpers.ts";
import { bootToolgen } from "./toolgen-boot.ts";

const fixture = setupBootModuleTests();
const ENABLED = "[tool_generation]\nenabled = true\n";

afterEach(() => {
  // Both brokers live as long as the process: no open prompt and no send may reach the next test.
  for (const broker of [toolgenConsent, toolgenSaveConsent]) {
    broker.clear();
    broker.setBroadcast(() => {});
  }
});

async function boot(over: Partial<Parameters<typeof bootToolgen>[0]> = {}) {
  const ipcOpts: Parameters<typeof bootToolgen>[0]["ipcOpts"] = {};
  const out = await bootToolgen({
    db: fixture.db,
    vault: fixture.vault,
    paths: fixture.paths,
    policyGate: fixture.policyGate,
    sandboxRunner: fixture.sandboxRunner,
    syncLogger: fixture.logger,
    llmRegistry: { llmRouter: {} as never },
    localIndex: { searchRankedAsync: () => Promise.reject(new Error("no search in this test")) },
    ipcOpts,
    ...over,
  });
  const ctx = ipcOpts.toolgenRpcCtx;
  if (ctx === undefined) throw new Error("the start set no tool generation context");
  if (ctx.invokeDeps === undefined) throw new Error("the start set no way to run a saved tool");
  return { out, ctx, invokeDeps: ctx.invokeDeps };
}

const save = (toolId: string): Promise<void> =>
  createSavedTool(fixture.db, fixture.paths.configDir, fixture.vault, toolId);

describe("what the start leaves and loads", () => {
  test("a credential of an earlier process is gone; the signing key of saved tools stays", async () => {
    await save("t1");
    await writeToolCredential(fixture.vault, "t9", "api.example.com", {
      type: "bearer",
      token: "x",
    });
    await boot();
    const left = await fixture.vault.listKeys("toolgen.");
    expect(left.filter((k) => !k.startsWith("toolgen.signing."))).toEqual([]);
    expect(left).toContain(TOOLGEN_SIGNING_PUBKEY);
  });

  test("a saved tool loads while tool generation is on, and not when the owner or the policy turned it off", async () => {
    await save("t1");
    const loaded = async (): Promise<string[]> =>
      (await boot()).out.toolgenRegistry.savedTools().map((s) => s.toolId);
    expect(await loaded()).toEqual([]);
    fixture.writeToml(ENABLED);
    expect(await loaded()).toEqual(["t1"]);
    fixture.policy.disabled.add("tool_generation");
    expect(await loaded()).toEqual([]);
  });

  test("a Vault that cannot be read does not stop the start: the tools are not offered, and the log says so", async () => {
    await save("t1");
    fixture.writeToml(ENABLED);
    const locked = async (): Promise<never> => {
      throw new Error("the keychain is locked");
    };
    const { out } = await boot({ vault: { ...fixture.vault, get: locked, listKeys: locked } });
    expect(out.toolgenRegistry.savedTools()).toEqual([]);
    expect(fixture.logLines.join("")).toContain("could not load saved tools into the registry");
  });
});

describe("starting a saved tool", () => {
  test("needs the saved row and the signing key", async () => {
    await save("t1");
    fixture.writeToml(ENABLED);
    const { invokeDeps } = await boot();
    await expect(invokeDeps.spawn("t2")).rejects.toMatchObject({ code: ERR_TOOLGEN_NOT_SAVED });
    await fixture.vault.delete(TOOLGEN_SIGNING_PUBKEY);
    await expect(invokeDeps.spawn("t1")).rejects.toMatchObject({
      code: ERR_TOOLGEN_PUBKEY_UNAVAILABLE,
    });
  });

  test("the sandbox is asked about the tool's own policy, and a disabled row gives its reason", async () => {
    await save("t1");
    fixture.writeToml(ENABLED);
    const { invokeDeps } = await boot();
    expect(invokeDeps.confinementUnavailable("t1")).toBeNull();
    expect(fixture.confined).toEqual(["toolgen.t1"]);
    expect(invokeDeps.disabledReasonFor("t1")).toBeNull();
    setSavedToolDisabled(fixture.db, "t1", "signature_mismatch");
    expect(invokeDeps.disabledReasonFor("t1")).toBe("signature_mismatch");
    expect(invokeDeps.disabledReasonFor("never-saved")).toBeNull();
  });
});

const digest = (): string => artifactDigest(artifact("t1"));

describe("a tool that runs", () => {
  let spawned: ReturnType<typeof spyOn> | undefined;
  let fetched: ReturnType<typeof spyOn> | undefined;
  afterEach(() => {
    spawned?.mockRestore();
    fetched?.mockRestore();
  });

  /** A child in memory: a call makes it ask the gateway for `url`, and it answers with what the gateway said. */
  function childAskingFor(url: string): void {
    let call: unknown;
    const child = fakeSubprocess((msg) => {
      if (msg["method"] === "describe")
        return { id: msg["id"], result: { name: "t", description: "d" } };
      if (msg["method"] !== "call") return { id: call, result: msg["result"] ?? msg["error"] };
      call = msg["id"];
      return { id: "f1", method: BROKERED_FETCH_METHOD, params: { url } };
    });
    spawned = spyOn(Bun, "spawn").mockImplementation(
      (() => child.sub) as unknown as typeof Bun.spawn,
    );
    fetched = spyOn(globalThis, "fetch").mockImplementation(
      (async () => new Response("hello", { status: 200 })) as unknown as typeof fetch,
    );
  }

  test("gets only the hosts its signed artifact names, and each request is in the outbound ledger (I39)", async () => {
    // An address needs no name lookup, so this test asks no resolver; the request itself is the fake above.
    const approvedHosts = ["8.8.8.8", "localhost"];
    await createSavedTool(fixture.db, fixture.paths.configDir, fixture.vault, "t1", {
      approvedHosts,
    });
    fixture.writeToml(ENABLED);
    const { invokeDeps } = await boot();
    const ask = async (url: string): Promise<string> => {
      childAskingFor(url);
      const handle = await invokeDeps.spawn("t1");
      const answer = JSON.stringify(await handle.call({}));
      await handle.close();
      spawned?.mockRestore();
      return answer;
    };
    expect(await ask("https://8.8.8.8/x")).toContain('"body":"hello"');
    expect(await ask("https://other.example/x")).toContain("host not on the approved envelope");
    expect(await ask("https://localhost/x")).toContain("resolves to a forbidden address");
    expect(
      fixture.db.query("SELECT destination, result_status FROM egress_ledger ORDER BY id").all(),
    ).toEqual([
      { destination: "8.8.8.8", result_status: "authorized" },
      { destination: "other.example", result_status: "blocked" },
      { destination: "localhost", result_status: "blocked" },
    ]);
  });

  test("a model's allowed call runs the tool in its own folder and brings its answer back", async () => {
    await save("t1");
    fixture.writeToml(ENABLED);
    const { out } = await boot();
    childAskingFor("https://other.example/x");
    const pin = { expectedDigest: digest(), approvalAuditId: 7, stillAllowed: () => true };
    const outcome = await out.toolgenModelDoor.invoke("t1", {}, pin);
    expect(outcome).toMatchObject({ status: "executed", toolId: "t1" });
    expect(spawned?.mock.calls[0]?.[1]).toMatchObject({
      cwd: savedToolDir(fixture.paths.configDir, "t1"),
    });
  });

  test("a tool of this session whose process ends no longer counts as live", async () => {
    const { out, ctx } = await boot();
    childAskingFor("https://other.example/x");
    const envelope = {
      sessionId: "s1",
      scriptPath: join(ctx.gateDeps.scriptDir("t1"), "index.ts"),
      approvedAt: 1,
      artifact: artifact("t1"),
    };
    const handle = await ctx.gateDeps.spawn(envelope);
    out.toolgenRegistry.register(envelope, () => handle.close());
    expect(out.toolgenRegistry.countForSession("s1")).toBe(1);
    await handle.close();
    await until(() => out.toolgenRegistry.isTerminated("t1"));
    expect(out.toolgenRegistry.countForSession("s1")).toBe(0);
  });
});

describe("the model's door (I60)", () => {
  test("a call whose access ended while it waited starts nothing, and its record names the approval", async () => {
    await save("t1");
    fixture.writeToml(ENABLED);
    const { out } = await boot();
    const outcome = await out.toolgenModelDoor.invoke(
      "t1",
      {},
      { expectedDigest: digest(), approvalAuditId: 7, stillAllowed: () => false },
    );
    expect(outcome).toMatchObject({ status: "refused", code: ERR_TOOLGEN_MODEL_ACCESS_WITHDRAWN });
    const rows = fixture.db
      .query("SELECT action_json FROM audit_log WHERE action_type = 'tool.invoke'")
      .all() as { action_json: string }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.action_json ?? "{}")).toMatchObject({ approvedBy: 7 });
  });

  test("only the artifact the owner approved starts", async () => {
    await save("t1");
    fixture.writeToml(ENABLED);
    const { out } = await boot();
    expect(out.toolgenModelDoor.savedDigest("t1")).toBe(digest());
    expect(out.toolgenModelDoor.savedDigest("never-saved")).toBeNull();
    const pin = { expectedDigest: "0".repeat(64), approvalAuditId: 7, stillAllowed: () => true };
    expect(await out.toolgenModelDoor.invoke("t1", {}, pin)).toMatchObject({
      status: "refused",
      code: ERR_TOOLGEN_ARTIFACT_CHANGED,
    });
  });

  test("the switch, the list and the policy are read at the call", async () => {
    const { toolgenModelDoor: door } = (await boot()).out;
    expect(door.config()).toMatchObject({ enabled: false, modelTools: [] });
    fixture.writeToml(`${ENABLED}model_tools = ["t1"]\n`);
    expect(door.config()).toMatchObject({ enabled: true, modelTools: ["t1"] });
    fixture.policy.disabled.add("tool_generation");
    expect(door.enforced()?.capabilitiesDisabled.has("tool_generation")).toBe(true);
    door.warn?.("an unknown id");
    expect(fixture.logLines.join("")).toContain("an unknown id");
  });

  test.each([
    { governed: false, signatureValid: false, unverified: false },
    { governed: true, signatureValid: true, unverified: false },
    { governed: true, signatureValid: false, unverified: true },
  ])(
    "governed=$governed with a valid signature=$signatureValid: unverified=$unverified",
    async ({ unverified, ...state }) => {
      const { out } = await boot();
      Object.assign(fixture.policy, state);
      expect(out.toolgenModelDoor.policyUnverified()).toBe(unverified);
    },
  );
});

describe("the owner's context", () => {
  test("creating and saving ask under their own names, and an answer to one is no answer to the other", async () => {
    const { out, ctx } = await boot();
    const sent: Array<{ method: string; requestId: string }> = [];
    out.bindIpc({
      notifyKind: (kind, method, params) => {
        // Each prompt goes to `cli` and to `ui` (I63); one of the two sends is enough to follow it.
        if (kind === "cli") sent.push({ method, requestId: String(params["requestId"]) });
        return 1;
      },
    });
    const input: ToolgenApprovalInput = {
      toolId: "t1",
      toolName: "generated_t1",
      description: "list open PRs",
      body: "export async function run() { return 1; }",
      approvedHosts: [],
      credentialHosts: [],
      inputSchema: { type: "object", properties: {} },
      grounding: { kind: "description_only" },
      initiator: "owner",
    };
    const create = ctx.gateDeps.requestApproval(input, 60_000);
    const keep = ctx.saveDeps.requestApproval({ ...input, persistence: true }, 60_000);
    expect(sent.map((s) => s.method)).toEqual([
      "toolgen.approvalRequest",
      "toolgen.saveApprovalRequest",
    ]);
    const [createId = "", keepId = ""] = sent.map((s) => s.requestId);
    expect(ctx.consent.respond(keepId, true)).toBe(false);
    expect(ctx.saveConsent.respond(createId, true)).toBe(false);
    expect(ctx.saveConsent.respond(keepId, false)).toBe(true);
    expect(ctx.consent.respond(createId, true)).toBe(true);
    expect([await create, await keep]).toEqual(["approved", "denied"]);
  });

  test("the three dependency sets read the policy at the call", async () => {
    const { ctx, invokeDeps } = await boot();
    fixture.policy.disabled.add("tool_generation");
    for (const deps of [ctx.gateDeps, ctx.saveDeps, invokeDeps]) {
      expect(deps.enforced?.capabilitiesDisabled.has("tool_generation")).toBe(true);
      expect(Math.abs(deps.now() - Date.now())).toBeLessThan(5_000);
    }
  });

  test("revoking a tool takes its script, its saved folder and its credentials, and no other tool's", async () => {
    await save("t1");
    await save("t2");
    fixture.writeToml(ENABLED);
    const { ctx } = await boot();
    const { configDir } = fixture.paths;
    await ctx.gateDeps.writeScript("t1", "export {};\n");
    expect(ctx.gateDeps.scriptDir("t1")).toBe(toolScriptDir(configDir, "t1"));
    for (const id of ["t1", "t2"]) {
      await writeToolCredential(fixture.vault, id, "api.example.com", {
        type: "bearer",
        token: "x",
      });
    }
    await ctx.removeScript("t1");
    await ctx.removeSavedDir("t1");
    await ctx.revokeCredentialsForTool("t1");
    expect(existsSync(toolScriptDir(configDir, "t1"))).toBe(false);
    expect(existsSync(savedToolDir(configDir, "t1"))).toBe(false);
    expect(existsSync(savedToolDir(configDir, "t2"))).toBe(true);
    const keys = await fixture.vault.listKeys("toolgen.");
    expect(keys.filter((k) => !k.startsWith("toolgen.signing."))).toEqual([
      toolCredentialKey("t2", "api.example.com"),
    ]);
  });

  test("the confinement probe gets a folder that exists, and a computer that cannot confine is refused", async () => {
    const { ctx } = await boot({
      sandboxRunner: { ...fixture.sandboxRunner, canConfine: () => "no sandbox on this computer" },
    });
    await expect(ctx.gateDeps.assertConfinement(artifact("t1").manifest)).rejects.toThrow(
      "no sandbox on this computer",
    );
    expect(existsSync(join(fixture.paths.sandboxDir, "toolgen-probe"))).toBe(true);
    expect(ctx.gateDeps.newId()).not.toBe(ctx.gateDeps.newId());
  });
});
