// An INSTALLED connector's tools behind the gateway's own write dispatcher and executor. The caller
// replaces `fetch`, so nothing leaves the process.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createBeforeStateRunner } from "../../engine/before-state.ts";
import type { ExecutorDelegationDep } from "../../engine/executor.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../../engine/executor.ts";
import type { ConnectorDispatcher, PlannedAction } from "../../engine/types.ts";
import { createConnectorWriteDispatcher } from "../connector-write-dispatch.ts";
import type { ConnectorWriteContext } from "../connector-write-transport.ts";
import { installedConnectorsPackageRoot } from "./connector-write-registrations.ts";

type Handler = (args: unknown) => Promise<unknown>;
type Schema = { parse(input: unknown): unknown };

async function load(id: string, file: string): Promise<Record<string, (arg: unknown) => void>> {
  const path = join(installedConnectorsPackageRoot(), "connectors", id, "src", file);
  return (await import(pathToFileURL(path).href)) as Record<string, (arg: unknown) => void>;
}

/** Every tool of the installed connector `id`, as the gateway runs it: schema, then the handler. */
export async function installedTools(id: string): Promise<ConnectorDispatcher> {
  const tools = new Map<string, { schema: Schema; run: Handler }>();
  const reads = await load(id, "tools/reads.ts");
  reads["registerReadTools"]?.((name: string, _d: string, schema: Schema, run: Handler) => {
    tools.set(name, { schema, run });
  });
  const writes = await load(id, "tools/writes.ts");
  writes["registerWriteTools"]?.({
    registerWriteTool: (name: string, _c: unknown, _d: string, schema: Schema, run: Handler) => {
      tools.set(name, { schema, run });
    },
  });
  return {
    dispatch: async (action) => {
      const named = String(action.payload?.["mcpToolId"]);
      const server = `${id.replaceAll("-", "_")}_`;
      const tool = tools.get(named) ?? tools.get(named.replace(server, ""));
      if (tool === undefined) throw new Error(`no tool ${named}`);
      return tool.run(tool.schema.parse(action.payload?.["input"]));
    },
  };
}

export interface WriteHarnessOptions {
  /** What the owner answers, after whatever `whileAsked` does to the target. */
  readonly approve?: boolean;
  readonly whileAsked?: () => void;
  readonly withRunner?: boolean;
  /** The workflow write step's runner, which reads the owner's own actions as well. */
  readonly readsEveryOrigin?: boolean;
  /** A live delegate who approves; `whileAsked` runs while they answer. */
  readonly delegate?: boolean;
}

export function writeHarness(connector: ConnectorDispatcher, opts: WriteHarnessOptions = {}) {
  const seen = {
    prompts: [] as string[],
    details: [] as unknown[],
    audits: [] as string[],
    egress: [] as string[],
    dispatched: [] as string[],
    calls: 0,
    delegateAsked: 0,
  };
  const delegation: ExecutorDelegationDep = {
    store: { activeDelegateFor: () => true, activeDelegateePeer: () => "peer-1" },
    isOperatorValid: () => true,
    requestRemote: async () => {
      seen.delegateAsked += 1;
      opts.whileAsked?.();
      return { kind: "answered", peerId: "peer-1", approved: true };
    },
  };
  const inner: ConnectorDispatcher = {
    dispatch: async (a: PlannedAction) => {
      seen.dispatched.push(a.type);
      return connector.dispatch(a);
    },
  };
  const dispatcher = createConnectorWriteDispatcher(inner, {
    countApiCall: () => {
      seen.calls += 1;
    },
  } as unknown as ConnectorWriteContext);
  const executor = new ToolExecutor(
    {
      requestApproval: async (prompt, details) => {
        seen.prompts.push(prompt);
        seen.details.push(details);
        opts.whileAsked?.();
        return { approved: opts.approve ?? true, answerSource: "human" as const };
      },
    },
    { recordAudit: (r) => void seen.audits.push(`${r.actionType} ${r.hitlStatus}`) },
    dispatcher,
    opts.delegate === true ? delegation : undefined,
    { append: (e) => void seen.egress.push(`${e.destination} ${e.resultStatus}`) },
    NO_POLICY_OVERLAY,
    undefined,
    {
      beforeState:
        opts.withRunner === false
          ? undefined
          : createBeforeStateRunner({ readsEveryOrigin: opts.readsEveryOrigin ?? false }),
    },
  );
  return { executor, seen };
}
