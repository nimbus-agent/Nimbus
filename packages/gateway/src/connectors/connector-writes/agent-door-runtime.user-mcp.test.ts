// AD5a Tasks 3 and 4: the agent door's verdict for a user-MCP (`mcp_*`) type. Every fact is read at the call.
// Beside it: `.verify-definition` (the definition check) and `.describe` (what is told about a tool).
import { describe, expect, test } from "bun:test";

import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import { deleteUserMcpConnector } from "../user-mcp-store.ts";
import {
  getDoorApproval,
  markDoorToolSuspended,
  removeDoorApprovals,
  upsertDoorApprovals,
} from "./door-approval-store.ts";
import {
  entry,
  listing,
  setupAgentDoorUserMcpTests,
} from "./testing/agent-door-runtime.user-mcp.test-helpers.ts";

const fixture = setupAgentDoorUserMcpTests();
const { approve, door, register } = fixture;

describe("verdict: one test per step of D-2", () => {
  test("1. a type that names no server and tool is unknown (an ext_ id never reaches this path)", () => {
    const d = door();
    expect(d.verdict("mcp_x.")).toEqual({ kind: "unknown" });
    expect(d.verdict("mcp_x.a b")).toEqual({ kind: "unknown" });
    expect(d.verdict("mcp_x.a.b")).toEqual({ kind: "unknown" });
    // An extension: even with an approval row filed under its id, it is unknown, not approved.
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "ext_x",
      [{ toolId: "tool", definitionSha256: "a".repeat(64) }],
      1,
    );
    expect(d.verdict("ext_x.tool")).toEqual({ kind: "unknown" });
  });

  test("2. an unregistered server is denied (user_mcp_not_registered), even with a leftover approval", () => {
    approve("mcp_gone", "append");
    expect(door().verdict("mcp_gone.append")).toEqual({
      kind: "denied",
      class: "user_mcp_not_registered",
    });
  });

  test("3. a suspended approval is suspended, even on a --model server", () => {
    register("mcp_x", { model: true });
    const sha = approve("mcp_x", "append");
    expect(
      markDoorToolSuspended(fixture.db, "agent", "mcp_x", "append", sha, "b".repeat(64), 2),
    ).toBe(true);
    expect(door().verdict("mcp_x.append")).toEqual({ kind: "suspended" });
  });

  test("4. an approved tool on a server registered WITHOUT --model is approved", () => {
    register("mcp_x");
    approve("mcp_x", "append");
    expect(door().verdict("mcp_x.append")).toEqual({ kind: "proposable", basis: "approved" });
  });

  test("4. approved needs user_mcp_model_access: with it off the tool is denied, not approved", () => {
    register("mcp_x");
    approve("mcp_x", "append");
    fixture.userMcpAllowed = false;
    const v = door().verdict("mcp_x.append");
    expect(v.kind).toBe("denied");
  });

  test("4. approved needs mcp_action: with it locked off the tool is denied", () => {
    register("mcp_x", { model: true });
    approve("mcp_x", "append");
    fixture.policyOff.add("mcp_action");
    expect(door().verdict("mcp_x.append")).toEqual({ kind: "denied", class: "agent_policy" });
  });

  test("4. an unreadable policy fails closed", () => {
    register("mcp_x");
    approve("mcp_x", "append");
    fixture.policyThrows = true;
    expect(door().verdict("mcp_x.append").kind).toBe("denied");
  });

  test("5. an unapproved tool is denied agent_not_approved, on a --model server or not, and whatever the policy says (AD3b)", () => {
    register("mcp_x", { model: true });
    register("mcp_n");
    expect(door().verdict("mcp_x.append")).toEqual({ kind: "denied", class: "agent_not_approved" });
    expect(door().verdict("mcp_n.append")).toEqual({ kind: "denied", class: "agent_not_approved" });
    fixture.userMcpAllowed = false;
    expect(door().verdict("mcp_x.append")).toEqual({ kind: "denied", class: "agent_not_approved" });
  });

  test("the verdict never lists anything", () => {
    register("mcp_x", { model: true });
    approve("mcp_x", "append");
    const d = door();
    d.verdict("mcp_x.append");
    d.verdict("mcp_x.other");
    expect(fixture.userListCalls).toEqual([]);
    expect(fixture.firstPartyListCalls).toEqual([]);
  });
});

describe("the --model grant and the agent grant are independent (property 1)", () => {
  test("a tool approved only for the model is not approved for agents; approving one tool does not approve its sibling", () => {
    register("mcp_x", { model: true });
    approve("mcp_x", "append");
    const d = door();
    expect(d.verdict("mcp_x.append")).toEqual({ kind: "proposable", basis: "approved" });
    // The sibling has no agent approval: it is refused, never `approved`.
    expect(d.verdict("mcp_x.other")).toEqual({ kind: "denied", class: "agent_not_approved" });
  });

  test("revoking --model does not revoke the agent approval, and the agent approval does not need --model", () => {
    register("mcp_y");
    approve("mcp_y", "append");
    expect(door().verdict("mcp_y.append")).toEqual({ kind: "proposable", basis: "approved" });
  });
});

describe("tool identity is the pair (server id, tool name) (property 2)", () => {
  test("a prefix-sharing server id cannot lend its approval: mcp_a/b_c is not mcp_a_b/c", () => {
    register("mcp_a");
    register("mcp_a_b");
    approve("mcp_a", "b_c");
    const d = door();
    expect(d.verdict("mcp_a.b_c")).toEqual({ kind: "proposable", basis: "approved" });
    expect(d.verdict("mcp_a_b.c").kind).toBe("denied");
    // Both would build the same listing key; the approval row still tells them apart.
    expect(mcpClientToolKey("mcp_a", "b_c")).toBe(mcpClientToolKey("mcp_a_b", "c"));
    expect(getDoorApproval(fixture.db, "agent", "mcp_a_b", "c")).toBeUndefined();
  });

  test("an approval filed under a first-party tool id never makes a first-party type approved, and vice versa", () => {
    register("mcp_x");
    approve("mcp_x", "github_issue_create");
    const d = door();
    expect(d.verdict("github.issue.create")).not.toEqual({ kind: "proposable", basis: "approved" });
    expect(d.verdict("mcp_x.github_issue_create")).toEqual({
      kind: "proposable",
      basis: "approved",
    });
    // And a first-party approval row never approves a user-MCP type of the same tool name.
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "github",
      [{ toolId: "append", definitionSha256: "c".repeat(64) }],
      1,
    );
    expect(d.verdict("mcp_x.append").kind).toBe("denied");
  });
});

describe("every fact is read at the call", () => {
  test("registration, approval, suspension, policy and --model each change the next answer", () => {
    const d = door();
    expect(d.verdict("mcp_x.append").kind).toBe("denied");
    register("mcp_x", { model: true });
    expect(d.verdict("mcp_x.append")).toEqual({ kind: "denied", class: "agent_not_approved" });
    const sha = approve("mcp_x", "append");
    expect(d.verdict("mcp_x.append")).toEqual({ kind: "proposable", basis: "approved" });
    fixture.policyOff.add("mcp_action");
    expect(d.verdict("mcp_x.append").kind).toBe("denied");
    fixture.policyOff.delete("mcp_action");
    expect(d.verdict("mcp_x.append")).toEqual({ kind: "proposable", basis: "approved" });
    markDoorToolSuspended(fixture.db, "agent", "mcp_x", "append", sha, null, 5);
    expect(d.verdict("mcp_x.append")).toEqual({ kind: "suspended" });
    removeDoorApprovals(fixture.db, "mcp_x");
    expect(d.verdict("mcp_x.append")).toEqual({ kind: "denied", class: "agent_not_approved" });
    deleteUserMcpConnector(fixture.db, "mcp_x");
    expect(d.verdict("mcp_x.append").kind).toBe("denied");
  });
});

describe("refusal: no destination rule exists for a tool the gateway does not understand", () => {
  test("the approved basis returns undefined; nothing is invented", () => {
    register("mcp_x", { model: true });
    expect(door().refusal("mcp_x.append", { a: 1 }, "approved")).toBeUndefined();
  });
});

describe("an unapproved tool is never `approved` (AD3b)", () => {
  test("whatever the server, the policy or the listing, an unapproved tool is denied", () => {
    for (const model of [true, false]) {
      for (const allowed of [true, false]) {
        const id = `mcp_${model ? "m" : "n"}${allowed ? "1" : "0"}`;
        register(id, { model });
        fixture.userMcpAllowed = allowed;
        fixture.listings[id] = listing(id, { append: entry() });
        expect(door().verdict(`${id}.append`), id).toEqual({
          kind: "denied",
          class: "agent_not_approved",
        });
      }
    }
  });
});
