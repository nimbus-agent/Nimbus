import {
  createMcpServer,
  type McpJsonObject,
  type McpServer,
  type McpTool,
  serveStdio,
} from "@nimbus-dev/sdk/mcp-server";
import { z } from "zod";
import { readGatewayState } from "../lib/gateway-process.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { optString } from "../lib/json-fields.ts";
import { asRecord } from "../lib/json-object.ts";
import { type CliBasePaths, getCliBasePaths } from "../paths.ts";
import { NIMBUS_VERSION } from "../version.ts";
import { INDEX_TOOL_SPECS } from "./adapter/index-tools.ts";
import { AGENT_TOOL_SPECS } from "./agent-tools.ts";
import {
  type CaptureToolSpec,
  type ClientLabel,
  captureToolsFor,
  kitLabel,
} from "./capture-tools.ts";
import type { McpIpcClientCtor } from "./client-surface.ts";
import { createDeps } from "./connection.ts";
import {
  type AdapterDeps,
  errorResult,
  jsonResult,
  runAgentClassifiedTool,
  type ToolResult,
  type ToolSpec,
} from "./tool-runtime.ts";

export { clampLimit, projectRankedItem, projectRankedItems } from "./adapter/project-items.ts";
export type { ClosableClient, IpcCallable, NotifyingClient } from "./client-surface.ts";
// `export … from`, not import-then-export, for every pure pass-through (Sonar S7763). The
// declarations live in `errors.ts` / `connection.ts` / `tool-runtime.ts` to keep `agent-tools.ts`
// free of a runtime import back into this module; importers (and tests) keep reaching them through
// `adapter.ts`. `createDeps` and `INDEX_TOOL_SPECS` stay import-bound because this module uses both.
export type { ConnectionEnv } from "./connection.ts";
export { GATEWAY_DOWN_MESSAGE, GatewayUnavailableError, isDisconnectError } from "./errors.ts";
export type { AdapterDeps, ToolResult, ToolSpec } from "./tool-runtime.ts";
export { AGENT_TOOLS_UNSUPPORTED_MESSAGE } from "./tool-runtime.ts";
export { createDeps, INDEX_TOOL_SPECS };

/**
 * The real I/O `createProductionDeps` composes: the CLI paths resolver, the gateway-state read and
 * the IPC client class.
 *
 * A parameter so the COMPOSITION — which paths the state is read from, which socket the client is
 * opened on, that it is connected before anything is sent, where the demo flag comes from — is
 * testable in-process. `test/helpers/cli-mocks.ts` replaces both backing modules with a
 * process-global `mock.module` for the rest of any combined `bun test` run, so a test cannot rely on
 * reaching the real ones; `test/fixtures/mcp-production-deps-probe.ts` drives the DEFAULT end to
 * end in a fresh process instead.
 */
export interface ProductionIo {
  readonly paths: () => CliBasePaths;
  readonly readGatewayState: (
    paths: CliBasePaths,
  ) => Promise<{ readonly socketPath: string } | undefined>;
  readonly IpcClient: McpIpcClientCtor;
}

/**
 * The real {@link ProductionIo}. A function rather than a module-level object, so each call reads
 * the imported bindings at that moment — exactly as the closures did before `io` existed.
 */
function productionIo(): ProductionIo {
  return { paths: getCliBasePaths, readGatewayState, IpcClient: ProvingIpcClient };
}

/**
 * Production deps: real gateway-state read + real ProvingIpcClient connect. The default `io` is built
 * per call, by {@link productionIo}.
 */
export function createProductionDeps(io: ProductionIo = productionIo()): AdapterDeps {
  return createDeps({
    readState: async () => {
      const s = await io.readGatewayState(io.paths());
      return s === undefined ? undefined : { socketPath: s.socketPath };
    },
    connect: async (socketPath: string) => {
      const client = new io.IpcClient(socketPath, { clientKind: null });
      await client.connect();
      return client;
    },
    demo: io.paths().demo === true,
  });
}

/**
 * The agent-classified tools: everything that serves gateway-SYNTHESISED output to the caller's
 * model, and therefore everything whose use must land in the egress ledger.
 *
 * `peekWhy` belongs here even though it is synchronous and reads no notification — it is
 * `agents.whyPeek`, it is ledgered by the same gateway-side chokepoint, and classifying it with the
 * index tools because of its call shape is exactly the mistake this list exists to prevent.
 *
 * Every entry runs through `runAgentClassifiedTool`, so reaching one on a gateway that cannot
 * attribute it yields an actionable error rather than an unrecorded brief.
 */
export const AGENT_CLASSIFIED_TOOL_SPECS: ToolSpec[] = [
  {
    name: "peekWhy",
    description:
      "Fast why-lens probe: returns a one-line explanation of why code is the way it is (author, commit, date, subject, PR, ticket), drawn from the local relationship graph. `ref` is a repo-relative `path[:line]` or a bare symbol name. Synchronous — use explainWhy for the full brief.",
    schema: { ref: z.string() },
    run: (deps, args) =>
      runAgentClassifiedTool(deps, async (c) =>
        jsonResult(await c.call("agents.whyPeek", { ref: optString(args, "ref") ?? "" })),
      ),
  },
  ...AGENT_TOOL_SPECS,
];

export const TOOL_SPECS: ToolSpec[] = [...INDEX_TOOL_SPECS, ...AGENT_CLASSIFIED_TOOL_SPECS];

/**
 * Whether this gateway can attribute MCP-served agent briefs, and so whether the agent tools may be
 * registered at all.
 *
 * A gateway that is merely NOT RUNNING is deliberately treated as capable: it is not an old
 * gateway, the tools are registered, and reaching one reports "Gateway is not running" through the
 * ordinary path. Withdrawing the tools because the gateway happened to be down when the editor
 * spawned this process would be a far worse failure than the one being fixed.
 */
export async function agentToolsSupported(deps: AdapterDeps): Promise<boolean> {
  try {
    await deps.getClient();
  } catch {
    return true;
  }
  return deps.agentToolsDisabledReason?.() === undefined;
}

/**
 * A tool's zod shape as the JSON Schema `tools/list` carries. The MCP layer sends it and does not
 * enforce it (`toolFor` does), so this is the ONE conversion: draft-07, the dialect the adapter has
 * always listed. `adapter-schema.test.ts` holds every tool's output equal to what the upstream MCP
 * SDK 1.32.0 listed before the adapter left it.
 */
export function toInputSchema(shape: Record<string, z.core.$ZodType>): McpJsonObject {
  return z.toJSONSchema(z.object(shape), { target: "draft-7", io: "input" }) as McpJsonObject;
}

/**
 * One tool as the MCP layer registers it. The layer hands a handler whatever the client sent, so
 * the arguments are checked against the tool's own shape HERE, before `run`: arguments the shape
 * rejects never reach the gateway, and `run` receives only the members the shape names.
 */
function toolFor(
  spec: Pick<ToolSpec, "name" | "description" | "schema">,
  annotations: McpJsonObject | undefined,
  run: (args: Record<string, unknown>, clientName: string | undefined) => Promise<ToolResult>,
): McpTool {
  const shape = z.object(spec.schema);
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: toInputSchema(spec.schema),
    ...(annotations === undefined ? {} : { annotations }),
    handler: async (args, ctx) => {
      const parsed = shape.safeParse(args);
      if (!parsed.success) {
        return errorResult(
          `Invalid arguments for tool ${spec.name}: ${z.prettifyError(parsed.error)}`,
        );
      }
      return run(asRecord(parsed.data), ctx.clientInfo?.name);
    },
  };
}

/**
 * Build the MCP server, reporting the CLI's own version as its server version.
 * `includeAgentTools: false` registers ONLY the nine read-only index tools — the fail-closed shape
 * for a gateway that rejects `session.declareKind`. Serving unrecorded briefs while `nimbus prove`
 * reports a clean scope is the exact failure this feature exists to close, so the honest answer is
 * to withhold the surface, not to warn about it on a stream the editor discards.
 *
 * The server answers both MCP eras from one process (`@nimbus-dev/sdk/mcp-server`): a client of
 * revision 2026-07-28, which sends its version and identity with every request, and a client that
 * opens with `initialize`. No tool here ever asks the client for input in the middle of a call:
 * approval happens at the owner's terminal, never through the agent's own client.
 */
export function buildMcpServer(
  deps: AdapterDeps,
  includeAgentTools = true,
  captureTools: readonly CaptureToolSpec[] = [],
): McpServer {
  const server = createMcpServer({ name: "nimbus", version: NIMBUS_VERSION });
  for (const s of includeAgentTools ? TOOL_SPECS : INDEX_TOOL_SPECS) {
    server.tool(toolFor(s, undefined, (args) => s.run(deps, args)));
  }
  for (const s of captureTools) {
    server.tool(
      toolFor(s, { ...s.annotations }, (args, clientName) => {
        // D-AD-13: the `--agent <kit>` value of the server entry when there is one, else the name
        // the client declared: with each request in the modern era, at `initialize` in the legacy
        // one. Both are display only.
        const label: ClientLabel =
          deps.agentKit === undefined ? () => clientName : kitLabel(deps.agentKit);
        return s.run(deps, args, label);
      }),
    );
  }
  return server;
}

/**
 * Build the server this gateway may honestly serve: the capability probe composed with the
 * registration decision.
 *
 * Extracted from `runMcpServerStdio` so the composition itself is testable. Probing and building
 * were only ever exercised SEPARATELY, which meant hard-coding `true` here would have kept every
 * test green while dissolving the owner-decided property — agent tools must not be registered
 * against a gateway that cannot ledger them. That is the whole safety guarantee resting on one
 * argument.
 */
export async function buildMcpServerForGateway(deps: AdapterDeps): Promise<McpServer> {
  const agent = await agentToolsSupported(deps);
  return buildMcpServer(deps, agent, await captureToolsFor(deps));
}

/** Run the MCP server over stdio (this process is launched by the editor). */
export async function runMcpServerStdio(deps: AdapterDeps): Promise<void> {
  const server = await buildMcpServerForGateway(deps);
  // Read once, here: what this process's stdio is when the server starts is what it serves on.
  const input = process.stdin;
  const output = process.stdout;
  // Not awaited: this resolves once the server is serving, as it always has. The process then
  // lives for as long as its stdin does, and no longer: when the input ends the gateway connection
  // is released, because an open IPC socket would otherwise keep the process alive after the
  // editor has gone.
  void serveStdio(server, {
    input,
    write: (line) => {
      output.write(line);
    },
  })
    .catch((e: unknown) => {
      // stderr is safe: the protocol channel is stdout.
      process.stderr.write(
        `nimbus-mcp: the MCP connection failed: ${e instanceof Error ? e.message : String(e)}\n`,
      );
      process.exitCode = 1;
    })
    .finally(async () => {
      await deps.close?.().catch(() => {});
    });
}
