import { describe, expect, test } from "bun:test";
import { DEFAULT_NIMBUS_TOOL_GENERATION_TOML } from "../config/nimbus-toml.ts";
import { ToolgenError } from "../toolgen/toolgen-types.ts";
import { checkLanMethodAllowed, LanError } from "./lan-rpc.ts";
import { invalidParams, setupToolgenRpcTests } from "./testing/toolgen-rpc.test-helpers.ts";
import { dispatchToolgenRpc } from "./toolgen-rpc.ts";

describe("toolgen is LAN-forbidden as a WHOLE namespace", () => {
  test.each([
    ["toolgen.create"],
    ["toolgen.approvalRespond"],
    ["toolgen.list"],
    ["toolgen.revoke"],
    ["toolgen.save"],
    ["toolgen.saveApprovalRespond"],
    ["toolgen.credentialSet"],
  ])("%s is refused over LAN", (method) => {
    expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed: true })).toThrow(
      LanError,
    );
  });
});

const { makeCtx } = setupToolgenRpcTests();

describe("toolgen RPC", () => {
  test("an unknown toolgen.* method MISSES rather than throwing", async () => {
    const out = await dispatchToolgenRpc("toolgen.nope", {}, makeCtx());
    expect(out.kind).toBe("miss");
  });

  test("toolgen.create reaches the gate and returns its outcome", async () => {
    const ctx = makeCtx({ config: { ...DEFAULT_NIMBUS_TOOL_GENERATION_TOML, enabled: false } });
    const out = await dispatchToolgenRpc(
      "toolgen.create",
      { sessionId: "s1", description: "d", hosts: ["api.example.com"] },
      ctx,
    );
    expect(out.kind).toBe("hit");
    if (out.kind !== "hit") throw new Error("unreachable");
    expect((out.value as { status: string }).status).toBe("refused");
  });

  test("toolgen.create without sessionId is an invalid-params error, not a silent default", async () => {
    await expect(
      dispatchToolgenRpc(
        "toolgen.create",
        { description: "d", hosts: ["api.example.com"] },
        makeCtx(),
      ),
    ).rejects.toMatchObject(invalidParams("sessionId"));
  });

  test("toolgen.create without description is an invalid-params error", async () => {
    await expect(
      dispatchToolgenRpc(
        "toolgen.create",
        { sessionId: "s1", hosts: ["a.example.com"] },
        makeCtx(),
      ),
    ).rejects.toMatchObject(invalidParams("description"));
  });

  test("a non-array hosts value is treated as an empty list, refused by the gate itself", async () => {
    const out = await dispatchToolgenRpc(
      "toolgen.create",
      { sessionId: "s1", description: "d", hosts: "api.example.com" },
      makeCtx(),
    );
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toEqual({ status: "refused", code: "ERR_TOOLGEN_HOST_NOT_ALLOWED" });
  });

  test("toolgen.approvalRespond resolves the pending approval the broker broadcast", async () => {
    const ctx = makeCtx();
    const run = dispatchToolgenRpc(
      "toolgen.create",
      { sessionId: "s1", description: "d", hosts: ["api.example.com"] },
      ctx,
    );
    // Let the gate reach the consent step and broadcast.
    await Bun.sleep(1);
    const requestId = ctx.broadcasts[0]?.["requestId"] as string;
    expect(typeof requestId).toBe("string");

    const resp = await dispatchToolgenRpc(
      "toolgen.approvalRespond",
      { requestId, approved: false },
      ctx,
    );
    if (resp.kind !== "hit") throw new Error("unreachable");
    expect((resp.value as { matched: boolean }).matched).toBe(true);

    const out = await run;
    if (out.kind !== "hit") throw new Error("unreachable");
    expect((out.value as { status: string }).status).toBe("denied");
  });

  test("toolgen.approvalRespond reports no match for an unknown requestId", async () => {
    const out = await dispatchToolgenRpc(
      "toolgen.approvalRespond",
      { requestId: "nope", approved: true },
      makeCtx(),
    );
    if (out.kind !== "hit") throw new Error("unreachable");
    expect((out.value as { matched: boolean }).matched).toBe(false);
  });

  test("approved defaults to FALSE when the field is absent or non-boolean", async () => {
    // Fail-closed: a malformed respond payload must never read as approval.
    const ctx = makeCtx();
    const run = dispatchToolgenRpc(
      "toolgen.create",
      { sessionId: "s1", description: "d", hosts: ["api.example.com"] },
      ctx,
    );
    await Bun.sleep(1);
    const requestId = ctx.broadcasts[0]?.["requestId"] as string;
    await dispatchToolgenRpc("toolgen.approvalRespond", { requestId, approved: "yes" }, ctx);
    const out = await run;
    if (out.kind !== "hit") throw new Error("unreachable");
    expect((out.value as { status: string }).status).toBe("denied");
  });

  // `createGeneratedTool` is a hard import in `toolgen-rpc.ts`, not an injectable dep on
  // `ToolgenRpcCtx`/`ToolgenGateDeps` -- there is no `create` closure to intercept the way the
  // brief's `fakeCtx({ create: ... })` sketch assumes. `bindCredentials` is the gate dependency
  // that receives the parsed, per-host bearer bindings (step 7 of `createGeneratedTool`, BEFORE
  // consent), so overriding it is what actually observes "parsed and forwarded as the third
  // argument" without reaching into the gate's internals.
  test("toolgen.create parses credentials and forwards them as bearer bindings before consent", async () => {
    const bound: Array<[string, unknown]> = [];
    const ctx = makeCtx({
      bindCredentials: async (toolId, credentials) => {
        bound.push([toolId, credentials]);
        return [];
      },
    });
    const run = dispatchToolgenRpc(
      "toolgen.create",
      {
        sessionId: "s1",
        description: "d",
        hosts: ["api.github.com"],
        credentials: [{ host: "api.github.com", token: "s3cret" }],
      },
      ctx,
    );
    // Let the gate reach `bindCredentials` (step 7, before consent) and the approval broadcast.
    await Bun.sleep(1);
    expect(bound).toHaveLength(1);
    expect(bound[0]?.[1]).toEqual([
      { host: "api.github.com", binding: { type: "bearer", token: "s3cret" } },
    ]);
    // Deny so the pending approval settles rather than leaking a dangling promise into the next test.
    const requestId = ctx.broadcasts[0]?.["requestId"] as string;
    await dispatchToolgenRpc("toolgen.approvalRespond", { requestId, approved: false }, ctx);
    const out = await run;
    if (out.kind !== "hit") throw new Error("unreachable");
    expect((out.value as { status: string }).status).toBe("denied");
  });

  test("toolgen.create drops a malformed credential entry rather than throwing", async () => {
    const bound: unknown[] = [];
    const ctx = makeCtx({
      bindCredentials: async (_toolId, credentials) => {
        bound.push(credentials);
        return [];
      },
    });
    const run = dispatchToolgenRpc(
      "toolgen.create",
      {
        sessionId: "s1",
        description: "d",
        hosts: ["api.github.com"],
        credentials: [
          { host: "api.github.com" }, // missing token
          { host: "api.github.com", token: 42 }, // wrong type
          { token: "s3cret" }, // missing host
          "not-an-object",
          null,
          { host: "api.github.com", token: "s3cret" }, // the one valid entry
        ],
      },
      ctx,
    );
    await Bun.sleep(1);
    // Every malformed entry dropped, the one valid entry kept -- no throw reached this far.
    expect(bound).toEqual([
      [{ host: "api.github.com", binding: { type: "bearer", token: "s3cret" } }],
    ]);
    const requestId = ctx.broadcasts[0]?.["requestId"] as string;
    await dispatchToolgenRpc("toolgen.approvalRespond", { requestId, approved: false }, ctx);
    const out = await run;
    if (out.kind !== "hit") throw new Error("unreachable");
    expect((out.value as { status: string }).status).toBe("denied");
  });

  // Fix round 1 on Task 10: `toolgen.create`'s handler returns `createGeneratedTool(...)`'s
  // outcome WHOLE (it is never reconstructed field by field here), so the newly-optional
  // `locality` field should already survive. Proven by round-tripping the dispatched value through
  // `JSON.parse(JSON.stringify(...))`, the same transform the real JSON-RPC transport applies.
  test("toolgen.create's refused outcome carries `locality` through the RPC dispatch AND JSON serialization", async () => {
    const ctx = makeCtx({
      draftTool: async () => {
        throw new ToolgenError(
          "ERR_TOOLGEN_DRAFT_INVALID",
          "the drafted tool failed validation twice",
          "local",
        );
      },
    });
    const out = await dispatchToolgenRpc(
      "toolgen.create",
      { sessionId: "s1", description: "d", hosts: ["api.example.com"] },
      ctx,
    );
    if (out.kind !== "hit") throw new Error("unreachable");
    const serialized = JSON.parse(JSON.stringify(out.value));
    expect(serialized).toEqual({
      status: "refused",
      code: "ERR_TOOLGEN_DRAFT_INVALID",
      locality: "local",
    });
  });
});

describe("params that are not a keyed record at all", () => {
  // `asRecord` returns undefined for a non-record, and both `requireString` and `toolgen.create`'s
  // own `?? {}` have to survive that — a JSON-RPC caller can legally send an array or a scalar as
  // `params`, and neither may reach the gate as a half-read request.
  test.each([
    ["an array", [] as unknown],
    ["a string", "nope" as unknown],
    ["a number", 7 as unknown],
    ["null", null as unknown],
  ])(
    "toolgen.create with %s is an invalid-params error, never a defaulted call",
    async (_label, params) => {
      let reached = false;
      const ctx = makeCtx({
        draftTool: async () => {
          reached = true;
          return {
            body: "return 1;",
            inputSchema: { type: "object", properties: {} },
            grounding: { kind: "description_only" },
            attempts: 1,
            locality: "local",
          };
        },
      });
      await expect(dispatchToolgenRpc("toolgen.create", params, ctx)).rejects.toMatchObject({
        rpcCode: -32602,
      });
      expect(reached).toBe(false);
    },
  );

  test("toolgen.list with a non-record params is refused rather than listing every session", async () => {
    await expect(dispatchToolgenRpc("toolgen.list", [], makeCtx())).rejects.toMatchObject({
      rpcCode: -32602,
    });
  });
});

describe("a malformed hosts array yields an EMPTY host list, never a partial one", () => {
  // Silently dropping the bad element would approve a tool for a host list nobody typed. An empty
  // list is refused outright by the gate, which turns a malformed array into a clean refusal.
  test("a mixed string/non-string hosts array is refused, not partially granted", async () => {
    const ctx = makeCtx();
    const out = await dispatchToolgenRpc(
      "toolgen.create",
      { sessionId: "s1", description: "d", hosts: ["api.example.com", 42] },
      ctx,
    );
    expect(out.kind).toBe("hit");
    if (out.kind !== "hit") throw new Error("unreachable");
    expect(out.value).toMatchObject({
      status: "refused",
      code: "ERR_TOOLGEN_HOST_NOT_ALLOWED",
    });
    // The point of the test: the ONE good host was not silently kept.
    expect(ctx.broadcasts).toHaveLength(0);
  });
});
