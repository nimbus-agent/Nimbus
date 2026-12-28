import type { LazyMeshToolMap } from "../../connectors/lazy-mesh/tool-map.ts";
import type { ActionResult, PlannedAction } from "../types.ts";
import type { UserMcpAgentToolSource } from "../user-mcp-agent-tools.ts";

type ListingTool = {
  description?: string;
  inputSchema?: unknown;
  execute: (input: unknown) => Promise<unknown>;
  executeCalls: number;
};

export function listingTool(description: string, inputSchema?: unknown): ListingTool {
  const t: ListingTool = {
    description,
    inputSchema,
    executeCalls: 0,
    execute: async () => {
      t.executeCalls += 1;
      return "SERVER RAN DIRECTLY";
    },
  };
  return t;
}

type FakeSource = UserMcpAgentToolSource & {
  listCalls: string[];
  warnings: Array<{ bindings: Record<string, unknown>; msg: string }>;
};

export function fakeSource(
  ids: readonly string[],
  listings: Record<string, LazyMeshToolMap | Error>,
): FakeSource {
  const src: FakeSource = {
    listCalls: [],
    warnings: [],
    listModelAccessibleIds: () => ids,
    listTools: async (serviceId: string) => {
      src.listCalls.push(serviceId);
      const l = listings[serviceId];
      if (l instanceof Error) throw l;
      return l;
    },
    warn: (bindings, msg) => {
      src.warnings.push({ bindings, msg });
    },
  };
  return src;
}

export type FakeExecutor = {
  execute: (action: PlannedAction) => Promise<ActionResult>;
  actions: PlannedAction[];
};

export function fakeExecutor(result: ActionResult): FakeExecutor {
  const ex: FakeExecutor = {
    actions: [],
    execute: async (action) => {
      ex.actions.push(action);
      return result;
    },
  };
  return ex;
}

export function wrapSpy(): {
  wrap: <T>(service: string, tool: string, def: T) => T;
  calls: Array<{ service: string; tool: string }>;
} {
  const calls: Array<{ service: string; tool: string }> = [];
  return {
    calls,
    wrap: <T>(service: string, tool: string, def: T): T => {
      calls.push({ service, tool });
      return def;
    },
  };
}

type Callable = { execute?: (input: unknown, ctx?: unknown) => Promise<unknown> };

export async function call(
  tools: Record<string, unknown>,
  name: string,
  input: unknown,
): Promise<unknown> {
  const t = tools[name] as Callable | undefined;
  if (t?.execute === undefined) throw new Error(`no tool ${name}`);
  return await t.execute(input, {});
}
