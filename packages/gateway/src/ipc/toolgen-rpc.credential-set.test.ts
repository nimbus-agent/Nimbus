import { describe, expect, test } from "bun:test";
import { ERR_TOOLGEN_CREDENTIAL_HOST_UNKNOWN } from "../toolgen/toolgen-types.ts";
import {
  invalidParams,
  makeEnvelope,
  makeSavedEnvelope,
  setupToolgenRpcTests,
  type TestCtx,
} from "./testing/toolgen-rpc.test-helpers.ts";
import { dispatchToolgenRpc } from "./toolgen-rpc.ts";

const { makeCtx } = setupToolgenRpcTests();

describe("toolgen.save", () => {
  test("dispatches to the save gate and returns its outcome", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.register(makeEnvelope("t1", "s1"), async () => {});
    const run = dispatchToolgenRpc("toolgen.save", { toolId: "t1" }, ctx);
    await Bun.sleep(1);
    const requestId = ctx.saveBroadcasts[0]?.["requestId"] as string;
    expect(typeof requestId).toBe("string");
    await dispatchToolgenRpc("toolgen.saveApprovalRespond", { requestId, approved: true }, ctx);
    const out = await run;
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toMatchObject({ status: "saved", toolId: "t1" });
  });

  // Carried-forward review item 1: this is the test that would fail if `saveDeps.requestApproval`
  // were mistakenly wired to the CREATE broker (`consent.request`) instead of the save one --
  // every other test in this file would still pass, because each injects its own stub. Asserting
  // on the METHOD NAME actually broadcast, not on broker instance identity, is what makes this a
  // real check of the wire rather than of `makeCtx`'s own wiring.
  test("routes its approval through toolgen.saveApprovalRequest, never the create broker's channel", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.register(makeEnvelope("t1", "s1"), async () => {});
    const seenMethods: string[] = [];
    ctx.saveConsent.setBroadcast((method, params) => {
      seenMethods.push(method);
      ctx.saveBroadcasts.push(params as Record<string, unknown>);
    });
    const run = dispatchToolgenRpc("toolgen.save", { toolId: "t1" }, ctx);
    await Bun.sleep(1);
    expect(seenMethods).toEqual(["toolgen.saveApprovalRequest"]);
    // The CREATE broker must never see this -- a wiring mistake would land a broadcast here too.
    expect(ctx.broadcasts).toHaveLength(0);
    const requestId = ctx.saveBroadcasts[0]?.["requestId"] as string;
    await dispatchToolgenRpc("toolgen.saveApprovalRespond", { requestId, approved: false }, ctx);
    const out = await run;
    if (out.kind !== "hit") throw new Error("unreachable");
    expect((out.value as { status: string }).status).toBe("denied");
  });

  test("without toolId is an invalid-params error", async () => {
    await expect(dispatchToolgenRpc("toolgen.save", {}, makeCtx())).rejects.toMatchObject(
      invalidParams("toolId"),
    );
  });

  test("refuses a tool that is not live in this registry", async () => {
    const ctx = makeCtx();
    const out = await dispatchToolgenRpc("toolgen.save", { toolId: "ghost" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toMatchObject({ status: "refused", code: "ERR_TOOLGEN_SAVE_NOT_LIVE" });
  });

  // Carried-forward review item 2: proves `ctx.saveDeps.enforced` is a REAL, live-checked field on
  // this ctx (not a stub that always reads as enabled) -- a wrong wiring in `toolgen-boot.ts` (e.g. an
  // always-empty `capabilitiesDisabled`) would make this refusal never fire in production even
  // though every gate-level unit test in `toolgen-save-gate.test.ts` still passes.
  test("refuses fail-closed when org policy disables tool_generation, via saveDeps' OWN enforced accessor", async () => {
    const ctx = makeCtx({}, { enforced: { capabilitiesDisabled: new Set(["tool_generation"]) } });
    ctx.gateDeps.registry.register(makeEnvelope("t1", "s1"), async () => {});
    const out = await dispatchToolgenRpc("toolgen.save", { toolId: "t1" }, ctx);
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toMatchObject({ status: "refused", code: "ERR_TOOLGEN_SAVE_DISABLED" });
  });
});

describe("toolgen.credentialSet", () => {
  /** A live envelope registered under `t1`, approved for `api.example.com` as a credential host. */
  function registerCredentialedLiveTool(ctx: TestCtx, toolId = "t1"): void {
    const envelope = makeEnvelope(toolId, "s1");
    ctx.gateDeps.registry.register(
      { ...envelope, artifact: { ...envelope.artifact, credentialHosts: ["api.example.com"] } },
      async () => {},
    );
  }

  test("refuses a host outside the signed credentialHosts", async () => {
    const ctx = makeCtx();
    registerCredentialedLiveTool(ctx);
    // Asserted via `.code`, never a message-text regex: named `ToolgenError` codes exist so a
    // caller distinguishes refusals without matching on message text (its own docstring), and
    // `.rejects.toMatchObject({ code })` still fails the test outright if the call unexpectedly
    // resolves instead of rejecting.
    await expect(
      dispatchToolgenRpc(
        "toolgen.credentialSet",
        { toolId: "t1", host: "evil.com", binding: { type: "bearer", token: "x" } },
        ctx,
      ),
    ).rejects.toMatchObject({ code: ERR_TOOLGEN_CREDENTIAL_HOST_UNKNOWN });
  });

  // Positive control: without this, "refuses unknown hosts" would pass for an implementation that
  // refused EVERY host.
  test("accepts a host that IS in credentialHosts", async () => {
    const ctx = makeCtx();
    registerCredentialedLiveTool(ctx);
    const out = await dispatchToolgenRpc(
      "toolgen.credentialSet",
      { toolId: "t1", host: "api.example.com", binding: { type: "bearer", token: "s3cret" } },
      ctx,
    );
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toEqual({ bound: true });
  });

  // The exact defect `toolgen-gate.ts:293-294` postmortems: normalising for the membership check
  // but forwarding the raw spelling elsewhere. An UPPERCASE host must be accepted for a tool whose
  // signed `credentialHosts` holds the lowercase name, and the write must land under the SAME
  // normalised key a later `nimbus tool credential set api.example.com` would also use.
  test("normalises an UPPERCASE host before checking membership AND before composing the Vault key", async () => {
    const ctx = makeCtx();
    registerCredentialedLiveTool(ctx);
    const out = await dispatchToolgenRpc(
      "toolgen.credentialSet",
      { toolId: "t1", host: "API.EXAMPLE.COM", binding: { type: "bearer", token: "s3cret" } },
      ctx,
    );
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toEqual({ bound: true });
    expect(await ctx.vault.get("toolgen.t1.api_pexample_pcom")).not.toBeNull();
  });

  test("normalises a URL-form host (scheme + path) the same way", async () => {
    const ctx = makeCtx();
    registerCredentialedLiveTool(ctx);
    const out = await dispatchToolgenRpc(
      "toolgen.credentialSet",
      {
        toolId: "t1",
        host: "https://api.example.com/v1",
        binding: { type: "bearer", token: "s3cret" },
      },
      ctx,
    );
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toEqual({ bound: true });
    expect(await ctx.vault.get("toolgen.t1.api_pexample_pcom")).not.toBeNull();
  });

  test("writes the credential to the Vault and never echoes its value back on the wire", async () => {
    // Distinctive enough for the never-echoed assertions below to be meaningful, and deliberately
    // NOT secret-SHAPED: the first version of this fixture was `sk_live_…`, Stripe's real live-key
    // prefix, and gitleaks flagged it as a `generic-api-key` — correctly, since a scanner cannot
    // know a money-moving credential is fake. A fixture proving a secret is never echoed does not
    // need to look like a real one.
    const SECRET = "nimbus-test-credential-value-DO-NOT-USE";
    const ctx = makeCtx();
    registerCredentialedLiveTool(ctx);
    const out = await dispatchToolgenRpc(
      "toolgen.credentialSet",
      { toolId: "t1", host: "api.example.com", binding: { type: "bearer", token: SECRET } },
      ctx,
    );
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(JSON.stringify(out.value)).not.toContain(SECRET);
    const stored = await ctx.vault.get("toolgen.t1.api_pexample_pcom");
    expect(stored).toContain(SECRET);
  });

  test("binds header and basic schemes too -- the first user-facing path for them", async () => {
    const ctx = makeCtx();
    registerCredentialedLiveTool(ctx);
    await dispatchToolgenRpc(
      "toolgen.credentialSet",
      {
        toolId: "t1",
        host: "api.example.com",
        binding: { type: "header", headerName: "X-Api-Key", value: "v" },
      },
      ctx,
    );
    const stored = await ctx.vault.get("toolgen.t1.api_pexample_pcom");
    expect(stored).toContain("header");

    await dispatchToolgenRpc(
      "toolgen.credentialSet",
      {
        toolId: "t1",
        host: "api.example.com",
        binding: { type: "basic", username: "u", password: "p" },
      },
      ctx,
    );
    const stored2 = await ctx.vault.get("toolgen.t1.api_pexample_pcom");
    expect(stored2).toContain("basic");
  });

  test("resolves credentialHosts from a SAVED (healthy) tool, not only a live ephemeral one", async () => {
    const ctx = makeCtx();
    ctx.gateDeps.registry.registerSaved(
      makeSavedEnvelope("tg_saved", { credentialHosts: ["api.example.com"] }),
    );
    const out = await dispatchToolgenRpc(
      "toolgen.credentialSet",
      {
        toolId: "tg_saved",
        host: "api.example.com",
        binding: { type: "bearer", token: "s3cret" },
      },
      ctx,
    );
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toEqual({ bound: true });
  });

  test("an unknown toolId resolves to an EMPTY credentialHosts and is refused fail-closed", async () => {
    const ctx = makeCtx();
    await expect(
      dispatchToolgenRpc(
        "toolgen.credentialSet",
        { toolId: "ghost", host: "api.example.com", binding: { type: "bearer", token: "x" } },
        ctx,
      ),
    ).rejects.toMatchObject({ code: ERR_TOOLGEN_CREDENTIAL_HOST_UNKNOWN });
  });

  test("without toolId, host or binding is an invalid-params error", async () => {
    // Refused in field order, each by name: an id first, then the host.
    await expect(dispatchToolgenRpc("toolgen.credentialSet", {}, makeCtx())).rejects.toMatchObject(
      invalidParams("toolId"),
    );
    await expect(
      dispatchToolgenRpc("toolgen.credentialSet", { toolId: "t1" }, makeCtx()),
    ).rejects.toMatchObject(invalidParams("host"));
  });

  test("a malformed binding.type is refused without leaking any supplied value", async () => {
    const ctx = makeCtx();
    registerCredentialedLiveTool(ctx);
    await expect(
      dispatchToolgenRpc(
        "toolgen.credentialSet",
        { toolId: "t1", host: "api.example.com", binding: { type: "nope" } },
        ctx,
      ),
    ).rejects.toThrow(/binding\.type/);
  });
});

describe("toolgen.credentialSet — a malformed binding is refused by FIELD NAME only", () => {
  /** A live tool approved for one credential host, as `registerCredentialedLiveTool` above. */
  function ctxWithCredentialedTool(): TestCtx {
    const ctx = makeCtx();
    const envelope = makeEnvelope("t1", "s1");
    ctx.gateDeps.registry.register(
      { ...envelope, artifact: { ...envelope.artifact, credentialHosts: ["api.example.com"] } },
      async () => {},
    );
    return ctx;
  }

  const OBJECT = "ERR_INVALID_PARAMS: binding (object) required";
  const BEARER = "ERR_INVALID_PARAMS: binding.token (non-empty string) required";
  const HEADER =
    "ERR_INVALID_PARAMS: binding.headerName and binding.value (non-empty strings) required";
  const BASIC =
    "ERR_INVALID_PARAMS: binding.username and binding.password (non-empty strings) required";
  // A value no refusal may echo: the refusals name fields, never what was in them.
  const SECRET = "nimbus-test-binding-value-DO-NOT-USE";

  test.each([
    ["no binding at all", undefined, OBJECT],
    ["a string binding", SECRET, OBJECT],
    ["an array binding", [SECRET], OBJECT],
    ["a bearer with no token", { type: "bearer" }, BEARER],
    ["a bearer with an empty token", { type: "bearer", token: "" }, BEARER],
    ["a bearer with a numeric token", { type: "bearer", token: 7 }, BEARER],
    ["a header with no name", { type: "header", value: SECRET }, HEADER],
    ["a header with an empty value", { type: "header", headerName: SECRET, value: "" }, HEADER],
    ["a basic with no password", { type: "basic", username: SECRET }, BASIC],
    ["a basic with an empty username", { type: "basic", username: "", password: SECRET }, BASIC],
  ])("%s", async (_label, binding, message) => {
    const ctx = ctxWithCredentialedTool();
    const err: unknown = await dispatchToolgenRpc(
      "toolgen.credentialSet",
      { toolId: "t1", host: "api.example.com", binding },
      ctx,
    ).then(
      (v) => new Error(`resolved: ${JSON.stringify(v)}`),
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ rpcCode: -32602, message });
    expect((err as Error).message).not.toContain(SECRET);
    // Refused before anything was written.
    expect(await ctx.vault.listKeys("toolgen.t1.")).toEqual([]);
  });
});
