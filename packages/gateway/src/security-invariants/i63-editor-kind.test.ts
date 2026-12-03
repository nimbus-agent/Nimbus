import { describe, expect, test } from "bun:test";
import { EGRESS_BEARING_CLIENT_KINDS } from "../egress/egress-bearing-kinds.ts";
import { mayUseOwnerScopedOncall } from "../ipc/agents-rpc/params-people.ts";
import { ClientKindStore } from "../ipc/server/client-kind.ts";
import {
  COMPUTER_USE_OFFER_BY_KIND,
  CONNECTOR_WRITE_OFFER_BY_KIND,
  USER_MCP_OFFER_BY_KIND,
} from "../ipc/server/inline-handlers.ts";
import { APPROVER_BY_KIND, CAPTURE_ROLE_BY_KIND } from "../mcp-sink/capture-client-policy.ts";

describe("I63 — a declared editor connection reads the owner's views and never writes or approves", () => {
  test("session.declareKind accepts editor", () => {
    expect(new ClientKindStore().declare("c1", "editor")).toBe("editor");
  });

  test("first declaration wins", () => {
    const s = new ClientKindStore();
    s.declare("c1", "cli");
    expect(s.declare("c1", "editor")).toBe("cli");
  });

  test("the per-kind tables give editor these rows", () => {
    expect(CAPTURE_ROLE_BY_KIND.editor).toBe("owner");
    expect(APPROVER_BY_KIND.editor).toBe(false);
    expect(USER_MCP_OFFER_BY_KIND.editor).toBe(true);
    expect(CONNECTOR_WRITE_OFFER_BY_KIND.editor).toBe(false);
    expect(COMPUTER_USE_OFFER_BY_KIND.editor).toBe(false);
    expect(EGRESS_BEARING_CLIENT_KINDS.editor).toBeNull();
    expect(mayUseOwnerScopedOncall({ kind: "editor" })).toBe(true);
  });
});
