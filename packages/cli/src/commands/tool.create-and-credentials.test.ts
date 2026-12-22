import { describe, expect, test } from "bun:test";
import { fakeDeps } from "./testing/tool.test-helpers.ts";
import { CLI_TOOLGEN_SESSION_ID, runTool, TOOL_EXIT_CODES, type ToolClient } from "./tool.ts";

describe("runTool create — non-TTY refusal (load-bearing #1)", () => {
  test("a non-interactive stdin refuses BEFORE any gateway call is made", async () => {
    const h = fakeDeps({ isInteractiveTty: () => false });
    await runTool(["create", "--description", "d", "--host", "a.example.com"], h.d);
    // This is the property that matters: if the TTY check were deleted, `calls` would contain a
    // `toolgen.create` entry. Asserting on the CALL LIST, not just the exit code, is what makes
    // this test fail for the right reason.
    expect(h.calls).toEqual([]);
    expect(h.codes).toEqual([TOOL_EXIT_CODES.refused]);
    expect(h.err.join("")).toContain(
      "tool create needs an interactive terminal for owner approval",
    );
    expect(h.err.join("")).toContain("LAN-forbidden and local-only");
  });

  test("an interactive TTY proceeds to call the gateway", async () => {
    const h = fakeDeps({ isInteractiveTty: () => true });
    await runTool(["create", "--description", "d", "--host", "a.example.com"], h.d);
    expect(h.calls.some((c) => c.method === "toolgen.create")).toBe(true);
  });
});

describe("runTool create — the credential IS sent, as a bearer binding, once", () => {
  test("a --credential host=token pair reaches toolgen.create as {host, token}", async () => {
    const SECRET = "sk_live_now_sent_over_ipc_1a2b3c";
    const h = fakeDeps();
    await runTool(
      [
        "create",
        "--description",
        "d",
        "--host",
        "a.example.com",
        "--credential",
        `a.example.com=${SECRET}`,
      ],
      h.d,
    );
    const createCall = h.calls.find((c) => c.method === "toolgen.create");
    expect(createCall).toBeDefined();
    const params = createCall?.params as Record<string, unknown>;
    // The gateway now consumes this field (Task 10) -- the `<host>=<token>` the owner typed reaches
    // `toolgen.create` as exactly one `{host, token}` pair, not zero and not duplicated.
    expect(params["credentials"]).toEqual([{ host: "a.example.com", token: SECRET }]);
  });

  test("no --credential at all still sends an EMPTY credentials array, not an absent field", async () => {
    const h = fakeDeps();
    await runTool(["create", "--description", "d", "--host", "a.example.com"], h.d);
    const createCall = h.calls.find((c) => c.method === "toolgen.create");
    const params = createCall?.params as Record<string, unknown>;
    expect(params["credentials"]).toEqual([]);
  });
});

describe("runTool create — credentials never echoed (load-bearing #2)", () => {
  test("a --credential token never appears in any rendered output, including on failure", async () => {
    const SECRET = "sk_live_super_secret_value_9f8e7d";
    const h = fakeDeps();
    await runTool(
      [
        "create",
        "--description",
        "d",
        "--host",
        "a.example.com",
        "--credential",
        `a.example.com=${SECRET}`,
      ],
      h.d,
    );
    const everything = [...h.out, ...h.err].join("\n");
    expect(everything).not.toContain(SECRET);
  });

  test("a --bearer token given to credential set never appears in any rendered output", async () => {
    const SECRET = "sk_live_another_secret_value";
    const h = fakeDeps();
    await runTool(["credential", "set", "tg_a", "a.example.com", "--bearer", SECRET], h.d);
    const everything = [...h.out, ...h.err].join("\n");
    expect(everything).not.toContain(SECRET);
  });

  test("--json list output never carries a credential value", async () => {
    const client: ToolClient = {
      onNotification: () => {},
      call: async (method) => {
        if (method === "toolgen.list") {
          return {
            tools: [
              {
                toolId: "tg_a",
                toolName: "generated_tg_a",
                description: "d",
                approvedHosts: ["a.example.com"],
                credentialHosts: ["a.example.com"],
                approvedAt: 0,
              },
            ],
          };
        }
        return {};
      },
    };
    const h = fakeDeps({ runWithClient: async (fn) => fn(client) });
    await runTool(["list", "--json"], h.d);
    const text = h.out.join("");
    expect(text).toContain("a.example.com"); // the host is expected to show
    expect(text).not.toMatch(/token|bearer|password|secret/i);
  });
});

describe("runTool revoke — drops both halves via one RPC call (load-bearing #3)", () => {
  test("calls toolgen.revoke with the tool id -- the gateway-side handler drops the registry AND the on-disk script for this one call", async () => {
    const h = fakeDeps();
    await runTool(["revoke", "tg_a"], h.d);
    expect(h.calls).toEqual([{ method: "toolgen.revoke", params: { toolId: "tg_a" } }]);
    expect(h.out.join("")).toContain("Revoked tg_a");
  });
});

describe("runTool credential set — a real gateway call (no longer a permanent refusal stub)", () => {
  test("calls toolgen.credentialSet with the tool id, host, and a bearer binding", async () => {
    const h = fakeDeps();
    await runTool(["credential", "set", "tg_a", "a.example.com", "--bearer", "t"], h.d);
    expect(h.calls).toEqual([
      {
        method: "toolgen.credentialSet",
        params: {
          toolId: "tg_a",
          host: "a.example.com",
          binding: { type: "bearer", token: "t" },
        },
      },
    ]);
    expect(h.out.join("")).toContain("Credential bound for tg_a @ a.example.com");
  });

  test("sends a header binding as {type, headerName, value}", async () => {
    const h = fakeDeps();
    await runTool(
      ["credential", "set", "tg_a", "a.example.com", "--header", "X-Api-Key", "v"],
      h.d,
    );
    const call = h.calls.find((c) => c.method === "toolgen.credentialSet");
    expect((call?.params as { binding: unknown })?.binding).toEqual({
      type: "header",
      headerName: "X-Api-Key",
      value: "v",
    });
  });

  test("sends a basic binding as {type, username, password}", async () => {
    const h = fakeDeps();
    await runTool(["credential", "set", "tg_a", "a.example.com", "--basic", "u", "p"], h.d);
    const call = h.calls.find((c) => c.method === "toolgen.credentialSet");
    expect((call?.params as { binding: unknown })?.binding).toEqual({
      type: "basic",
      username: "u",
      password: "p",
    });
  });

  test("a gateway refusal (e.g. an unknown credential host) is reported and exits refused", async () => {
    // Mirrors the REAL gateway message shape (`ipc/toolgen-rpc.ts`'s `toolgen.credentialSet`
    // handler): named codes travel on `.code`, never embedded into `.message` -- see that file's
    // own comment on why (Task 1 of this branch reverted the embedded-code pattern once already).
    const h = fakeDeps({
      runWithClient: async (fn) =>
        fn({
          onNotification: () => {},
          call: async () => {
            throw new Error(
              'host "evil.com" (normalised: "evil.com") is not among tool "tg_a"\'s approved credential hosts: []',
            );
          },
        }),
    });
    await runTool(["credential", "set", "tg_a", "evil.com", "--bearer", "t"], h.d);
    expect(h.err.join("")).toContain("is not among tool");
    expect(h.err.join("")).toContain("approved credential hosts");
    expect(h.codes).toEqual([TOOL_EXIT_CODES.refused]);
  });
});

describe("runTool save — non-TTY refusal, mirroring create", () => {
  test("a non-interactive stdin refuses BEFORE any gateway call is made", async () => {
    const h = fakeDeps({ isInteractiveTty: () => false });
    await runTool(["save", "tg_a"], h.d);
    expect(h.calls).toEqual([]);
    expect(h.codes).toEqual([TOOL_EXIT_CODES.refused]);
    expect(h.err.join("")).toContain("tool save needs an interactive terminal for owner approval");
    expect(h.err.join("")).toContain("LAN-forbidden and local-only");
  });
});

describe("runTool run — headless-capable by design, unlike create/save (no isInteractiveTty guard)", () => {
  test("a non-interactive stdin still calls the gateway -- run obtains no consent of its own", async () => {
    const h = fakeDeps({
      isInteractiveTty: () => false,
      runWithClient: async (fn) =>
        fn({
          onNotification: () => {},
          call: async (method, params) => {
            h.calls.push({ method, params });
            return { status: "executed", toolId: "t1", result: "ok", durationMs: 1 };
          },
        }),
    });
    await runTool(["run", "t1"], h.d);
    expect(h.calls).toEqual([{ method: "toolgen.invoke", params: { toolId: "t1", input: {} } }]);
    expect(h.codes).toEqual([0]);
  });

  test("never registers an approval broadcast handler or asks the owner anything", async () => {
    let asked = false;
    let registered = false;
    const h = fakeDeps({
      ask: async () => {
        asked = true;
        return true;
      },
      runWithClient: async (fn) =>
        fn({
          onNotification: () => {
            registered = true;
          },
          call: async () => ({ status: "executed", toolId: "t1", result: "ok", durationMs: 1 }),
        }),
    });
    await runTool(["run", "t1"], h.d);
    expect(asked).toBe(false);
    expect(registered).toBe(false);
  });
});

describe("runTool — CLI_TOOLGEN_SESSION_ID is stable across invocations", () => {
  test("create and list use the SAME session id, so list can find what create registered", async () => {
    const createH = fakeDeps();
    await runTool(["create", "--description", "d", "--host", "a.example.com"], createH.d);
    const createCall = createH.calls.find((c) => c.method === "toolgen.create");
    if (createCall === undefined) throw new Error("expected a toolgen.create call");
    expect((createCall.params as { sessionId: string }).sessionId).toBe(CLI_TOOLGEN_SESSION_ID);

    const listH = fakeDeps();
    await runTool(["list"], listH.d);
    const listCall = listH.calls.find((c) => c.method === "toolgen.list");
    if (listCall === undefined) throw new Error("expected a toolgen.list call");
    expect((listCall.params as { sessionId: string }).sessionId).toBe(CLI_TOOLGEN_SESSION_ID);
  });
});

describe("runTool orchestration — general", () => {
  test("an ARG error never opens a connection, and exits refused", async () => {
    const h = fakeDeps();
    await runTool(["create", "--allow-net"], h.d);
    expect(h.calls).toEqual([]);
    expect(h.codes).toEqual([TOOL_EXIT_CODES.refused]);
    expect(h.err.join("")).toContain("Unknown flag");
  });

  test("a transport failure is reported and exits refused, never 0", async () => {
    const h = fakeDeps({
      runWithClient: async () => {
        throw new Error("Gateway is not running");
      },
    });
    await runTool(["create", "--description", "d", "--host", "a.example.com"], h.d);
    expect(h.err.join("")).toContain("Gateway is not running");
    expect(h.codes).toEqual([TOOL_EXIT_CODES.refused]);
  });

  test("registers the approval handler, which answers over the SAME client", async () => {
    const h = fakeDeps();
    await runTool(["create", "--description", "d", "--host", "a.example.com"], h.d);
    const notify = h.notifier();
    expect(notify).toBeDefined();
    await notify?.({
      requestId: "r9",
      toolId: "tg_a",
      toolName: "generated_tg_a",
      description: "d",
      body: "1",
      approvedHosts: ["a.example.com"],
      credentialHosts: [],
    });
    const respond = h.calls.find((c) => c.method === "toolgen.approvalRespond");
    expect(respond?.params).toEqual({ requestId: "r9", approved: true });
  });
});
