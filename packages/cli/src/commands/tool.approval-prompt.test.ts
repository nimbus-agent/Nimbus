import { describe, expect, test } from "bun:test";
import { fakeDeps, harness } from "./testing/tool.test-helpers.ts";
import {
  handleToolApprovalBroadcast,
  handleToolSaveApprovalBroadcast,
  runTool,
  type ToolClient,
} from "./tool.ts";

describe("runTool save — the save approval prompt discloses PERSISTENCE, and answers over its OWN broker", () => {
  test("registers toolgen.saveApprovalRequest and answers via toolgen.saveApprovalRespond -- never the create pair", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    let notify: ((params: unknown) => unknown) | undefined;
    const client: ToolClient = {
      onNotification: (method, h) => {
        // Only the SAVE method may be registered on this call -- registering
        // `toolgen.approvalRequest` here would mean `runSaveCmd` wired the wrong broker's prompt.
        expect(method).toBe("toolgen.saveApprovalRequest");
        notify = h;
      },
      call: async (method, params) => {
        calls.push({ method, params });
        if (method === "toolgen.save") {
          // Simulate the gateway broadcasting mid-call, the way `ConsentBroker.request` does.
          await notify?.({
            requestId: "r1",
            toolId: "tg_a",
            toolName: "generated_tg_a",
            description: "d",
            body: "return 1;",
            approvedHosts: ["a.example.com"],
            credentialHosts: [],
            initiator: "owner",
            persistence: true,
          });
          return { status: "saved", toolId: "tg_a" };
        }
        return { matched: true };
      },
    };
    const shown: string[] = [];
    const h = fakeDeps({
      runWithClient: async (fn) => fn(client),
      ask: async (message: string) => {
        shown.push(message);
        return true;
      },
    });
    await runTool(["save", "tg_a"], h.d);
    // The prompt discloses that this is a STANDING approval, distinct from create's copy.
    expect(shown[0]).toContain("EVERY future session");
    expect(shown[0]).toContain("STANDING APPROVAL");
    // Answered via the SAVE broker's own respond method, never `toolgen.approvalRespond`.
    const respond = calls.find((c) => c.method.endsWith("ApprovalRespond"));
    expect(respond?.method).toBe("toolgen.saveApprovalRespond");
    expect(respond?.params).toEqual({ requestId: "r1", approved: true });
  });
});

describe("runTool create — the approval prompt shows the VERBATIM body (load-bearing #4)", () => {
  test("the body the owner is asked to approve reaches `ask` unmodified", async () => {
    const BODY = "export default async function main() { return 42; }";
    const shown: string[] = [];
    const client: ToolClient = {
      onNotification: (_m, h) => {
        // Simulate the gateway broadcasting the approval request mid-call, the way
        // `createGeneratedTool` does via `ConsentBroker.request`.
        void h({
          requestId: "r1",
          toolId: "tg_a",
          toolName: "generated_tg_a",
          description: "d",
          body: BODY,
          approvedHosts: ["a.example.com"],
          credentialHosts: [],
          initiator: "owner",
        });
      },
      call: async (method) => {
        if (method === "toolgen.create") return { status: "registered", toolId: "tg_a" };
        return { matched: true };
      },
    };
    const h = fakeDeps({
      runWithClient: async (fn) => fn(client),
      ask: async (message: string) => {
        shown.push(message);
        return true;
      },
    });
    await runTool(["create", "--description", "d", "--host", "a.example.com"], h.d);
    expect(shown[0]).toContain(BODY);
  });
});

describe("the approval prompt renders a WELL-FORMED inputSchema and grounding from the wire", () => {
  // Every broadcast test above sends either no schema or a malformed one, so the arm that turns a
  // valid wire schema into the parameter list the owner approves was only ever reached through
  // `formatToolApprovalPrompt` directly -- never through the handler, the only path production
  // takes. These pin that arm field by field, through both handlers.
  const BASE = {
    toolName: "generated_tg_s",
    description: "d",
    body: "return 1;",
    approvedHosts: ["a.example.com"],
    credentialHosts: [],
  };

  const NOT_GROUNDED = "no indexed API specification matched";

  test("scalar, array, required and optional parameters each render with their own marker", async () => {
    const h = harness();
    await handleToolApprovalBroadcast(
      {
        ...BASE,
        requestId: "p1",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "what to search for" },
            tags: { type: "array", items: { type: "string" } },
            limit: { type: "number" },
            verbose: { type: "boolean" },
          },
          required: ["query"],
        },
        grounding: { kind: "endpoints", count: 3, services: ["github-api", "jira-api"] },
      },
      h.ask,
      h.respond,
    );
    expect(h.shown[0]).toContain(
      "  parameters:       query: string (required), tags: string[]?, limit: number?, verbose: boolean?\n",
    );
    expect(h.shown[0]).toContain(
      "  grounding:        3 indexed endpoint(s) from github-api, jira-api\n",
    );
    expect(h.shown[0]).not.toContain(NOT_GROUNDED);
    expect(h.answered).toEqual([{ requestId: "p1", approved: false }]);
  });

  test("a malformed property is DROPPED on its own, never taking the well-formed ones with it", async () => {
    const h = harness();
    await handleToolApprovalBroadcast(
      {
        ...BASE,
        requestId: "p2",
        inputSchema: {
          type: "object",
          properties: {
            kept: { type: "string" },
            objectTyped: { type: "object" },
            notARecord: "string",
            arrayOfObjects: { type: "array", items: { type: "object" } },
            arrayWithoutItems: { type: "array" },
            alsoKept: { type: "array", items: { type: "boolean" } },
          },
        },
      },
      h.ask,
      h.respond,
    );
    expect(h.shown[0]).toContain("  parameters:       kept: string?, alsoKept: boolean[]?\n");
    for (const dropped of ["objectTyped", "notARecord", "arrayOfObjects", "arrayWithoutItems"]) {
      expect(h.shown[0]).not.toContain(dropped);
    }
    expect(h.answered).toEqual([{ requestId: "p2", approved: false }]);
  });

  test("a parameter literally named __proto__ is SHOWN to the owner, not swallowed by the prototype setter", async () => {
    // JSON.parse, not an object literal: only JSON.parse creates an OWN `__proto__` key, which is
    // exactly what a wire payload decoded from JSON-RPC carries.
    const inputSchema: unknown = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string"},"x":{"type":"number"}},"required":["__proto__"]}',
    );
    const h = harness();
    await handleToolApprovalBroadcast({ ...BASE, requestId: "p3", inputSchema }, h.ask, h.respond);
    expect(h.shown[0]).toContain("  parameters:       __proto__: string (required), x: number?\n");
  });

  // What this can see is the RENDERED marker: a mixed list must not be discarded whole. Whether the
  // non-string entries are filtered out first is invisible here -- property names are strings, so
  // a stray 7 or null can never match one either way.
  test("a required list mixing in non-strings still marks its string entries; a non-array required marks nothing", async () => {
    const properties = { query: { type: "string" }, n: { type: "number" } };
    const filtered = harness();
    await handleToolApprovalBroadcast(
      {
        ...BASE,
        requestId: "p4",
        inputSchema: { type: "object", properties, required: [7, "query", null] },
      },
      filtered.ask,
      filtered.respond,
    );
    expect(filtered.shown[0]).toContain(
      "  parameters:       query: string (required), n: number?\n",
    );

    const notAnArray = harness();
    await handleToolApprovalBroadcast(
      { ...BASE, requestId: "p5", inputSchema: { type: "object", properties, required: "query" } },
      notAnArray.ask,
      notAnArray.respond,
    );
    expect(notAnArray.shown[0]).toContain("  parameters:       query: string?, n: number?\n");
    expect(notAnArray.shown[0]).not.toContain("(required)");
  });

  test("an object schema with no properties at all renders 'none'", async () => {
    const h = harness();
    await handleToolApprovalBroadcast(
      { ...BASE, requestId: "p6", inputSchema: { type: "object" } },
      h.ask,
      h.respond,
    );
    expect(h.shown[0]).toContain("  parameters:       none\n");
  });

  test.each([
    ["a non-numeric count", { kind: "endpoints", count: "2", services: ["a"] }],
    ["a services field that is not an array", { kind: "endpoints", count: 2, services: "a" }],
    ["no services field at all", { kind: "endpoints", count: 2 }],
  ])("endpoints grounding with %s discloses the draft as a guess", async (_label, grounding) => {
    const h = harness();
    await handleToolApprovalBroadcast({ ...BASE, requestId: "g1", grounding }, h.ask, h.respond);
    expect(h.shown[0]).toContain(NOT_GROUNDED);
    expect(h.shown[0]).not.toContain("indexed endpoint(s)");
  });

  test("endpoints grounding keeps only the string service names", async () => {
    const h = harness();
    await handleToolApprovalBroadcast(
      {
        ...BASE,
        requestId: "g2",
        grounding: { kind: "endpoints", count: 2, services: ["a", 5, "b"] },
      },
      h.ask,
      h.respond,
    );
    expect(h.shown[0]).toContain("  grounding:        2 indexed endpoint(s) from a, b\n");
  });

  test("the SAVE prompt renders the same well-formed schema and grounding", async () => {
    const h = harness();
    await handleToolSaveApprovalBroadcast(
      {
        ...BASE,
        requestId: "s9",
        persistence: true,
        inputSchema: {
          type: "object",
          properties: { ids: { type: "array", items: { type: "number" } } },
          required: ["ids"],
        },
        grounding: { kind: "endpoints", count: 1, services: ["svc"] },
      },
      h.ask,
      h.respond,
    );
    expect(h.shown[0]).toContain("STANDING APPROVAL");
    expect(h.shown[0]).toContain("  parameters:       ids: number[] (required)\n");
    expect(h.shown[0]).toContain("  grounding:        1 indexed endpoint(s) from svc\n");
    expect(h.answered).toEqual([{ requestId: "s9", approved: false }]);
  });
});
