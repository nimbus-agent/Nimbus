import { describe, expect, test } from "bun:test";

import { FILE_SEARCH_OFFER_BY_KIND } from "./agent-invoke-params.ts";
import type { ClientKind } from "./client-kind.ts";
import { dispatchAgentInvoke, dispatchEngineAskStream } from "./inline-handlers.ts";
import {
  makeCtx,
  makeSession,
  setupInlineHandlersTests,
} from "./testing/inline-handlers.test-helpers.ts";

setupInlineHandlersTests();

const EXPECTED: Record<ClientKind, boolean> = {
  cli: true,
  ui: false,
  editor: false,
  unknown: false,
  mcp: false,
  http: false,
  chatops: false,
  fleet: false,
  push: false,
};

function capture(kind: ClientKind): {
  ctx: ReturnType<typeof makeCtx>;
  params: Promise<Record<string, unknown>>;
} {
  const called = Promise.withResolvers<Record<string, unknown>>();
  const ctx = makeCtx({
    agentInvokeHandler: async (p: unknown) => {
      called.resolve(p as Record<string, unknown>);
      return { reply: "ok" };
    },
    clientKind: kind,
  });
  return { ctx, params: called.promise };
}

describe("file search by name is offered from the session's kind only", () => {
  test("the whole table: cli alone", () => {
    expect({ ...FILE_SEARCH_OFFER_BY_KIND }).toEqual(EXPECTED);
  });

  for (const kind of Object.keys(EXPECTED) as ClientKind[]) {
    test(`both entry points, kind ${kind} -> ${String(EXPECTED[kind])}`, async () => {
      for (const dispatch of [dispatchAgentInvoke, dispatchEngineAskStream]) {
        const { ctx, params } = capture(kind);
        const { session } = makeSession();
        // What the caller sends is ignored.
        await dispatch(ctx, session, "c", { input: "x", offerFileSearch: true });
        expect((await params)["offerFileSearch"]).toBe(EXPECTED[kind]);
      }
    });
  }
});
