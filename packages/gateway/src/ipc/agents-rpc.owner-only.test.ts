import { describe, expect, test } from "bun:test";
import { LOCAL_ONLY_SYNTHESIS_METHODS } from "../agents/_lib/agent-synthesis-runner.ts";
import { OWNER_ONLY_AGENT_METHODS } from "../agents/_lib/owner-only-agents.ts";
import { OWNER_WRITE_BY_KIND } from "./_lib/owner-kinds.ts";
import { dispatchAgentsRpc, FLEET_ELIGIBILITY, resolveExternalAgentMethod } from "./agents-rpc.ts";
import { checkLanMethodAllowed } from "./lan-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { freshDb } from "./testing/agents-rpc.test-helpers.ts";

const KINDS = Object.keys(OWNER_WRITE_BY_KIND) as ClientKind[];

/** The briefs that refuse this kind of caller. The refusal comes first, so the bad params stop every other one. */
async function refusedTo(kind: ClientKind): Promise<string[]> {
  const db = freshDb();
  const refused: string[] = [];
  for (const method of Object.keys(FLEET_ELIGIBILITY)) {
    try {
      await dispatchAgentsRpc(method, "not an object", {
        db,
        notify: () => {},
        caller: { clientId: "c", kind },
      });
    } catch (e) {
      if (String(e).includes(`ERR_AGENT_FORBIDDEN_CLIENT: ${method} `)) refused.push(method);
    }
  }
  return refused.sort();
}

describe("the owner-only briefs", () => {
  test.each(KINDS)("the list is what a %s caller is refused", async (kind) => {
    const expected = OWNER_WRITE_BY_KIND[kind] ? [] : [...OWNER_ONLY_AGENT_METHODS].sort();
    expect(await refusedTo(kind)).toEqual(expected);
  });

  test.each(OWNER_ONLY_AGENT_METHODS)("%s stays off every other door", (method) => {
    expect(resolveExternalAgentMethod(method.slice("agents.".length))).toBeNull();
    expect(LOCAL_ONLY_SYNTHESIS_METHODS.has(method)).toBe(true);
    for (const writeAllowed of [true, false]) {
      expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
        /not callable over LAN/,
      );
    }
  });
});
